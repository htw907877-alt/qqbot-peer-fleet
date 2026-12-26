// 中文城市 → 坐标 的兜底映射 + 省份消歧。
//
// 为什么要它（2026-10-18 实测）：open-meteo 的地理编码对中文有几个坑：
//   · "新余"      → 命中"广东新余"（错！真新余在江西），正确结果排第二
//   · "新余市"    → 查不到（带"市"字就失配）
//   · "江西新余"  → 查不到（省市连写不支持）
//   · "纽约"      → 查不到（中文译名不在它的库里）
// 只靠 API 会给出**别的城市**的天气，比查不到更糟。
// 所以：先查本地表（含省份消歧），命中就用；不中再退回 API + 让用户确认。

/**
 * 常用城市坐标表（人工校准，重点覆盖易错的同名城市）。
 * 键为不带"市/县"后缀的简体名。
 */
export const CITY_TABLE = {
  // ── 用户所在及周边（江西）──
  '新余': { lat: 27.8105, lon: 114.9333, admin: '江西省', country: '中国' },
  '南昌': { lat: 28.6820, lon: 115.8579, admin: '江西省', country: '中国' },
  '九江': { lat: 29.7051, lon: 116.0019, admin: '江西省', country: '中国' },
  '赣州': { lat: 25.8310, lon: 114.9350, admin: '江西省', country: '中国' },
  '宜春': { lat: 27.8144, lon: 114.4162, admin: '江西省', country: '中国' },
  '吉安': { lat: 27.1138, lon: 114.9927, admin: '江西省', country: '中国' },
  '抚州': { lat: 27.9490, lon: 116.3581, admin: '江西省', country: '中国' },
  '上饶': { lat: 28.4548, lon: 117.9434, admin: '江西省', country: '中国' },
  '景德镇': { lat: 29.2687, lon: 117.1784, admin: '江西省', country: '中国' },
  '萍乡': { lat: 27.6229, lon: 113.8547, admin: '江西省', country: '中国' },
  '鹰潭': { lat: 28.2602, lon: 117.0692, admin: '江西省', country: '中国' },

  // ── 一线/新一线 ──
  '北京': { lat: 39.9042, lon: 116.4074, admin: '北京市', country: '中国' },
  '上海': { lat: 31.2304, lon: 121.4737, admin: '上海市', country: '中国' },
  '广州': { lat: 23.1291, lon: 113.2644, admin: '广东省', country: '中国' },
  '深圳': { lat: 22.5431, lon: 114.0579, admin: '广东省', country: '中国' },
  '杭州': { lat: 30.2741, lon: 120.1551, admin: '浙江省', country: '中国' },
  '南京': { lat: 32.0603, lon: 118.7969, admin: '江苏省', country: '中国' },
  '苏州': { lat: 31.2989, lon: 120.5853, admin: '江苏省', country: '中国' },
  '成都': { lat: 30.5728, lon: 104.0668, admin: '四川省', country: '中国' },
  '重庆': { lat: 29.5630, lon: 106.5516, admin: '重庆市', country: '中国' },
  '武汉': { lat: 30.5928, lon: 114.3055, admin: '湖北省', country: '中国' },
  '西安': { lat: 34.3416, lon: 108.9398, admin: '陕西省', country: '中国' },
  '长沙': { lat: 28.2282, lon: 112.9388, admin: '湖南省', country: '中国' },
  '郑州': { lat: 34.7466, lon: 113.6254, admin: '河南省', country: '中国' },
  '天津': { lat: 39.3434, lon: 117.3616, admin: '天津市', country: '中国' },
  '合肥': { lat: 31.8206, lon: 117.2272, admin: '安徽省', country: '中国' },
  '福州': { lat: 26.0745, lon: 119.2965, admin: '福建省', country: '中国' },
  '厦门': { lat: 24.4798, lon: 118.0894, admin: '福建省', country: '中国' },
  '济南': { lat: 36.6512, lon: 117.1201, admin: '山东省', country: '中国' },
  '青岛': { lat: 36.0671, lon: 120.3826, admin: '山东省', country: '中国' },
  '沈阳': { lat: 41.8057, lon: 123.4315, admin: '辽宁省', country: '中国' },
  '大连': { lat: 38.9140, lon: 121.6147, admin: '辽宁省', country: '中国' },
  '哈尔滨': { lat: 45.8038, lon: 126.5349, admin: '黑龙江省', country: '中国' },
  '长春': { lat: 43.8171, lon: 125.3235, admin: '吉林省', country: '中国' },
  '石家庄': { lat: 38.0428, lon: 114.5149, admin: '河北省', country: '中国' },
  '太原': { lat: 37.8706, lon: 112.5489, admin: '山西省', country: '中国' },
  '昆明': { lat: 25.0389, lon: 102.7183, admin: '云南省', country: '中国' },
  '贵阳': { lat: 26.6470, lon: 106.6302, admin: '贵州省', country: '中国' },
  '南宁': { lat: 22.8170, lon: 108.3665, admin: '广西壮族自治区', country: '中国' },
  '海口': { lat: 20.0444, lon: 110.1999, admin: '海南省', country: '中国' },
  '兰州': { lat: 36.0611, lon: 103.8343, admin: '甘肃省', country: '中国' },
  '西宁': { lat: 36.6171, lon: 101.7782, admin: '青海省', country: '中国' },
  '银川': { lat: 38.4872, lon: 106.2309, admin: '宁夏回族自治区', country: '中国' },
  '乌鲁木齐': { lat: 43.8256, lon: 87.6168, admin: '新疆维吾尔自治区', country: '中国' },
  '拉萨': { lat: 29.6520, lon: 91.1721, admin: '西藏自治区', country: '中国' },
  '呼和浩特': { lat: 40.8424, lon: 111.7490, admin: '内蒙古自治区', country: '中国' },

  // ── 港澳台 ──
  '香港': { lat: 22.3193, lon: 114.1694, admin: '香港特别行政区', country: '中国' },
  '澳门': { lat: 22.1987, lon: 113.5439, admin: '澳门特别行政区', country: '中国' },
  '台北': { lat: 25.0330, lon: 121.5654, admin: '台湾省', country: '中国' },

  // ── 国际（中文译名，open-meteo 查不到）──
  '纽约': { lat: 40.7128, lon: -74.0060, admin: 'New York', country: '美国' },
  '洛杉矶': { lat: 34.0522, lon: -118.2437, admin: 'California', country: '美国' },
  '旧金山': { lat: 37.7749, lon: -122.4194, admin: 'California', country: '美国' },
  '华盛顿': { lat: 38.9072, lon: -77.0369, admin: 'DC', country: '美国' },
  '西雅图': { lat: 47.6062, lon: -122.3321, admin: 'Washington', country: '美国' },
  '伦敦': { lat: 51.5074, lon: -0.1278, admin: 'England', country: '英国' },
  '巴黎': { lat: 48.8566, lon: 2.3522, admin: 'Île-de-France', country: '法国' },
  '柏林': { lat: 52.5200, lon: 13.4050, admin: 'Berlin', country: '德国' },
  '东京': { lat: 35.6762, lon: 139.6503, admin: '東京都', country: '日本' },
  '大阪': { lat: 34.6937, lon: 135.5023, admin: '大阪府', country: '日本' },
  '首尔': { lat: 37.5665, lon: 126.9780, admin: '서울', country: '韩国' },
  '新加坡': { lat: 1.3521, lon: 103.8198, admin: 'Singapore', country: '新加坡' },
  '悉尼': { lat: -33.8688, lon: 151.2093, admin: 'NSW', country: '澳大利亚' },
  '莫斯科': { lat: 55.7558, lon: 37.6173, admin: 'Moscow', country: '俄罗斯' },
  '迪拜': { lat: 25.2048, lon: 55.2708, admin: 'Dubai', country: '阿联酋' },

  // ── 易混淆同名城市（显式指定正确的那一个）──
  '朝阳': { lat: 41.5737, lon: 120.4508, admin: '辽宁省', country: '中国' },  // 辽宁朝阳（非北京朝阳区）
  '海南': { lat: 36.2833, lon: 100.6167, admin: '青海省', country: '中国' },  // 青海海南州（容易误判成海南省）
};

/** 省份关键词：用于把「江西新余」这类输入拆成 省 + 市 */
export const PROVINCE_HINTS = [
  '江西', '湖南', '湖北', '广东', '广西', '江苏', '浙江', '安徽', '福建',
  '山东', '河南', '河北', '山西', '陕西', '辽宁', '吉林', '黑龙江',
  '四川', '云南', '贵州', '海南', '甘肃', '青海', '宁夏', '新疆',
  '西藏', '内蒙古', '北京', '上海', '天津', '重庆',
];

/** 去掉行政区后缀，便于查表 */
export function normalizeCityName(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/[@\s]+/g, '')
    .replace(/(特别行政区|自治区|自治州|地区|城市|市辖区|县|区|市)$/u, '');
}

/**
 * 从「江西新余」这类省市连写里拆出省份和城市。
 * @returns {{ province: string|null, city: string }}
 */
export function splitProvince(raw) {
  const s = String(raw ?? '').trim();
  for (const p of PROVINCE_HINTS) {
    if (s.startsWith(p) && s.length > p.length) {
      return { province: p, city: s.slice(p.length) };
    }
  }
  return { province: null, city: s };
}

/**
 * 查本地表。
 * @param {string} raw 用户输入（可能含省份）
 * @returns {{ lat:number, lon:number, admin:string, country:string, matched:string }|null}
 */
export function lookupCity(raw) {
  const { province, city } = splitProvince(raw);
  const norm = normalizeCityName(city);
  if (!norm) return null;

  const hit = CITY_TABLE[norm];
  if (!hit) return null;

  // 若用户指定了省份，但表里的省份与之不符 → 不认（避免"河北杭州"这种乱配）
  if (province && hit.admin && !hit.admin.startsWith(province) && !province.startsWith(hit.admin.replace(/[省市]$/u, ''))) {
    return null;
  }
  return { ...hit, matched: `${norm}${province ? '（' + province + '）' : ''}` };
}

/** WMO 天气代码 → 中文描述 */
export const WMO_CODE = {
  0: '晴', 1: '多云转晴', 2: '多云', 3: '阴',
  45: '雾', 48: '霜雾',
  51: '小毛毛雨', 53: '毛毛雨', 55: '大毛毛雨',
  56: '冻毛毛雨', 57: '强冻毛毛雨',
  61: '小雨', 63: '中雨', 65: '大雨',
  66: '冻雨', 67: '强冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '米雪',
  80: '阵雨', 81: '强阵雨', 82: '暴雨',
  85: '阵雪', 86: '强阵雪',
  95: '雷阵雨', 96: '雷阵雨伴冰雹', 99: '强雷暴伴冰雹',
};

export function describeWmo(code) {
  return WMO_CODE[code] ?? `未知(${code})`;
}
