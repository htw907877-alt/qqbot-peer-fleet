// state/ 目录 ACL 收紧的**唯一实现**。
//
// 为什么单独成模块：这套逻辑原本在桥接进程（`src/bridge.js` 的 hardenStateDirAcl）和
// 安装脚本（`scripts/harden-state-acl.mjs`）里各写了一份，两份带着**同一个** bug：
//
//   icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /grant:r ... /T /C
//
// `(OI)(CI)` 是**目录专用**的继承标志。icacls 把它套到 `/T` 展开出来的**文件**上会失败，
// 而同一句里的 `/inheritance:r` 已经把文件原有的继承 ACE 摘掉了 —— 净结果是**子文件
// DACL 被清空，连属主自己都读不了**。实测后果：state/ 下 50 个子文件变成空 DACL，
// 桥接读不到自己的控制台令牌（"Access to the path ... is denied"），而启动日志只报
// 「未能收紧权限」，完全看不出已经造成了破坏。
//
// 第二个 bug 让第一个 bug 反复发生：回读自检用 `/\(I\)/.test(整段输出)` 判断「继承链是否
// 断干净」。但 DSH 的 ACL 沙箱会把工作区（含 state/）标记为 Low 完整性，而
// `Mandatory Label\Low Mandatory Level:(I)(OI)(CI)(NW)` 这一行**永远**带 (I) ——
// 于是「已收紧」被误判成「未收紧」，**每次启动都重跑一遍那个破坏性命令**。
//
// 合并成一份实现，从结构上杜绝两份逻辑再次漂移。
//
// 正确顺序是四步，缺一不可：
//   1. 目录上停止继承；
//   2. 按 **SID** 删除宽松主体（不受系统显示语言影响）；
//   3. 对**每一个**条目显式授权 —— 不带 (OI)(CI)，所以对文件同样有效；
//   4. 给目录补一份可继承 ACE，让以后新建的文件自动拿到权限。
// 最后自检由调用方按需做（{@link isHardened}）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Authenticated Users=S-1-5-11, BUILTIN\Users=S-1-5-32-545, Everyone=S-1-1-0
const PERMISSIVE_SIDS = ['*S-1-5-11', '*S-1-5-32-545', '*S-1-1-0'];

/** icacls 的可执行封装（统一超时与隐藏窗口）。 */
export function icacls(args, timeout = 30000) {
  return spawnSync('icacls', args, { encoding: 'utf8', timeout, windowsHide: true });
}

/**
 * icacls 输出里是否还有**继承来的权限** ACE。
 *
 * 必须排除 Mandatory Label 行：那不是权限，而且 DSH 沙箱打过 Low 标签后它永远带 (I)。
 * 用全文 `/\(I\)/` 扫描会把「已收紧」判成「未收紧」，进而让调用方反复重跑破坏性命令。
 */
export function hasInheritedPermissionAce(icaclsOutput) {
  return String(icaclsOutput ?? '')
    .split(/\r?\n/)
    .filter((line) => !/Mandatory Label/i.test(line))
    .some((line) => /\(I\)/.test(line));
}

/** 是否还有本机任意用户可读的宽松主体授权。 */
export function hasPermissiveTrustee(icaclsOutput) {
  return /Authenticated Users|BUILTIN\\Users|\bEveryone\b/i.test(String(icaclsOutput ?? ''));
}

/**
 * 解码 `icacls /save` 输出的 SDDL 文件：Windows 上 `icacls /save` 恒写 UTF-16LE（带或不带 BOM），
 * 直接按 utf8 读取会在每个 ASCII 字符间夹入 NUL 字节导致正则永远匹配失败（fail-open）。
 */
export function decodeSddlBuffer(buf) {
  if (!buf || buf.length === 0) return '';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  // 无 BOM 时抽样判断奇数字节是否大多为 0x00（典型 ASCII UTF-16LE）
  const sample = Math.min(buf.length, 64);
  let nulls = 0;
  for (let i = 1; i < sample; i += 2) if (buf[i] === 0) nulls++;
  if (sample >= 4 && nulls >= Math.floor(sample / 4)) {
    return buf.toString('utf16le');
  }
  return buf.toString('utf8');
}

/**
 * 语言中立版宽松主体检测：按 **SID 与 SDDL 2 字母别名** 扫 SDDL（`icacls /save` 的输出）。
 * 英文名正则在非英文系统上会把「未收紧」误判成「已收紧」；SDDL 中 Everyone/Authenticated Users/Users/Anonymous
 * 常用短别名 WD/AU/BU/AN 表示，必须与完整 SID 一并识别。
 */
export function hasPermissiveTrusteeSddl(sddl) {
  return /(?:S-1-1-0\b|S-1-5-11\b|S-1-5-32-545\b|;(?:WD|AU|BU|AN)\))/.test(String(sddl ?? ''));
}

/**
 * 目标路径的权限是否已收紧：既没有继承来的权限 ACE，也没有宽松主体。
 * @param {string} target - 目录或文件路径。
 */
export function isHardened(target) {
  if (process.platform !== 'win32') {
    try { return (fs.statSync(target).mode & 0o077) === 0; } catch { return false; }
  }
  const res = icacls([target], 10000);
  if (res.error || res.status !== 0) return false;
  const out = res.stdout ?? '';
  if (hasInheritedPermissionAce(out) || hasPermissiveTrustee(out)) return false;
  // 名字检测只认英文系统；再用 SDDL 按 SID/短别名复核（语言中立，正确解码 UTF-16LE）。
  const tmp = path.join(os.tmpdir(), `qq-acl-${process.pid}-${Date.now()}.sddl`);
  try {
    const save = icacls([target, '/save', tmp, '/Q'], 10000);
    if (save.error || save.status !== 0) return false;
    return !hasPermissiveTrusteeSddl(decodeSddlBuffer(fs.readFileSync(tmp)));
  } catch {
    return false;
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

/**
 * 收紧一个**目录**及其整棵子树的权限。
 * @param {string} dir - 目标目录。
 * @returns {{ok: boolean, detail: string}}
 */
export function hardenDir(dir) {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); return { ok: true, detail: 'chmod 700' }; }
    catch (error) { return { ok: false, detail: error?.message ?? String(error) }; }
  }
  const user = process.env.USERNAME;
  if (!user) return { ok: false, detail: '无法确定当前用户名（%USERNAME% 为空）' };
  const steps = [
    [dir, '/inheritance:r', '/C', '/Q'],
    [dir, '/remove:g', ...PERMISSIVE_SIDS, '/T', '/C', '/Q'],
    [dir, '/T', '/C', '/Q', '/grant', `${user}:F`, '/grant', '*S-1-5-18:F', '/grant', '*S-1-5-32-544:F'],
    [dir, '/Q', '/grant', `${user}:(OI)(CI)F`, '/grant', '*S-1-5-18:(OI)(CI)F', '/grant', '*S-1-5-32-544:(OI)(CI)F']
  ];
  for (const args of steps) {
    const res = icacls(args);
    const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
    if (res.error) return { ok: false, detail: res.error.message };
    // /C 会让 icacls 继续处理剩余文件、即使全失败退出码仍是 0，所以必须同时看退出码与中英文错误。
    if (res.status !== 0 || /access is denied|拒绝访问/i.test(out)) {
      return { ok: false, detail: out.split('\n').filter(Boolean).slice(-3).join(' / ') || `icacls exit ${res.status}` };
    }
  }
  // 自检：属主必须仍能读到目录内容（防止把 DACL 清空这种"成功"的破坏），并复核 SDDL 确已收紧。
  try { fs.readdirSync(dir); }
  catch (error) { return { ok: false, detail: `收紧后目录已不可读，请检查 ACL（${error?.message ?? error}）` }; }
  if (!isHardened(dir)) return { ok: false, detail: '收紧后 ACL 复核仍未通过，请以管理员身份执行收紧命令' };
  return { ok: true, detail: 'icacls' };
}

/**
 * 收紧一个**文件**的权限（凭据文件用；文件不能带 (OI)(CI)）。
 * @param {string} file - 目标文件。
 * @returns {{ok: boolean, detail: string}}
 */
export function hardenFile(file) {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); return { ok: true, detail: 'chmod 600' }; }
    catch (error) { return { ok: false, detail: error?.message ?? String(error) }; }
  }
  const user = process.env.USERNAME;
  if (!user) return { ok: false, detail: '无法确定当前用户名（%USERNAME% 为空）' };
  const res = icacls([file, '/inheritance:r',
    '/grant:r', `${user}:F`, '/grant:r', '*S-1-5-18:F', '/grant:r', '*S-1-5-32-544:F', '/C', '/Q']);
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  if (res.error) return { ok: false, detail: res.error.message };
  if (res.status !== 0 || /access is denied|拒绝访问/i.test(out)) {
    return { ok: false, detail: out.split('\n').filter(Boolean).slice(-2).join(' / ') || `icacls exit ${res.status}` };
  }
  if (!isHardened(file)) return { ok: false, detail: '收紧后文件 ACL 复核未通过' };
  return { ok: true, detail: 'icacls' };
}

/**
 * 给人看的手动收紧命令（失败降级时打印）。
 *
 * 必须是**安全**的那一版：把 (OI)(CI) 授权和 /T 混在同一句里会把子文件 DACL 清空。
 */
export function manualDirCommand(dir) {
  if (process.platform !== 'win32') return `chmod -R go-rwx "${dir}"`;
  const d = `"${dir}"`;
  return [
    `icacls ${d} /inheritance:r /C /Q`,
    `icacls ${d} /remove:g "*S-1-5-11" "*S-1-5-32-545" "*S-1-1-0" /T /C /Q`,
    `icacls ${d} /T /C /Q /grant "%USERNAME%:F" /grant "SYSTEM:F" /grant "Admins:F"`,
    `icacls ${d} /Q /grant "%USERNAME%:(OI)(CI)F" /grant "SYSTEM:(OI)(CI)F" /grant "Admins:(OI)(CI)F"`
  ].join('\n             ');
}
