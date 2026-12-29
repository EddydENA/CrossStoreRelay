/**
 * 零外部依赖原生 OpenXML (.xlsx) 多工作表对账单生成器
 * 仅使用 Node.js 内置 zlib 模块打包标准 ECMA-376 Excel 文件。
 * 支持三张排版工作表：
 *   1. 月度结算单（A4 纵向一页签字版）
 *   2. 菜品销量汇总（仅统计已接单成交菜品）
 *   3. 订单明细（冻结首行、动态行高、纯文本长单号、彩色状态标色）
 */

'use strict';

const zlib = require('zlib');

// 固定北京时间偏移（UTC+8）
const BJ_OFFSET_MS = 8 * 3600 * 1000;

/** 预计算 IEEE 802.3 CRC-32 查找表 */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** 计算 Buffer 的无符号 32 位 CRC-32 */
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** 生成北京时间 DOS 时间与日期字段 */
function getBeijingDosDateTime() {
  const d = new Date(Date.now() + BJ_OFFSET_MS);
  const year = Math.max(1980, Math.min(2107, d.getUTCFullYear()));
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const minutes = d.getUTCMinutes();
  const seconds = Math.floor(d.getUTCSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/**
 * 纯 Node.js ZIP 打包器（UTF-8 文件名 + Deflate 压缩）
 * @param {Array<{name: string, data: Buffer|string}>} entries
 * @returns {Buffer}
 */
function buildZip(entries) {
  const { dosTime, dosDate } = getBeijingDosDateTime();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
    const crc = crc32(rawBuf);
    const compressedBuf = zlib.deflateRawSync(rawBuf, { level: 6 });

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);        // version needed to extract
    lfh.writeUInt16LE(0x0800, 6);    // general purpose bit flag: UTF-8
    lfh.writeUInt16LE(8, 8);         // compression method: DEFLATE
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressedBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);        // extra field length

    localParts.push(lfh, nameBuf, compressedBuf);

    // Central Directory File Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);        // version made by
    cdh.writeUInt16LE(20, 6);        // version needed
    cdh.writeUInt16LE(0x0800, 8);    // UTF-8 flag
    cdh.writeUInt16LE(8, 10);        // DEFLATE
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressedBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);        // extra length
    cdh.writeUInt16LE(0, 32);        // comment length
    cdh.writeUInt16LE(0, 34);        // disk number start
    cdh.writeUInt16LE(0, 36);        // internal file attributes
    cdh.writeUInt32LE(0, 38);        // external file attributes
    cdh.writeUInt32LE(offset, 42);   // relative offset of local header

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressedBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/** 剔除非法 XML 1.0 控制字符并做 XML 实体转义 */
function escXml(val) {
  const cleaned = String(val === null || val === undefined ? '' : val)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 列索引（0 起始）转 Excel 列字母（0->A, 25->Z, 26->AA） */
function colLetter(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** 估算自动换行后的行高（中文按 2 宽、ASCII 按 1 宽） */
function estimateRowHeight(pairs, minHeight) {
  let maxLines = 1;
  for (const [text, colWidth] of pairs) {
    const s = String(text === null || text === undefined ? '' : text);
    if (!s) continue;
    const cap = Math.max(6, Math.floor(colWidth * 0.92) - 1);
    const lines = s.split(/\r?\n/);
    let totalLines = 0;
    for (const line of lines) {
      let w = 0;
      for (let i = 0; i < line.length; i++) {
        w += line.charCodeAt(i) > 127 ? 2 : 1;
      }
      totalLines += Math.max(1, Math.ceil(w / cap));
    }
    if (totalLines > maxLines) maxLines = totalLines;
  }
  return Math.max(minHeight || 22, maxLines * 15 + 8);
}

/** 构建严格符合 ECMA-376 顺序的 styles.xml 与样式索引映射 */
function createStyles(mode) {
  const isMerchant = mode === 'merchant';
  const theme = isMerchant
    ? {
        primary: 'FF9A3412',     // 暖橙棕主标题
        header: 'FFC2410C',      // 表头深橙
        subBg: 'FFFFF7ED',       // 浅橙副标题底色
        sectionBg: 'FFFFEDD5',   // 分区栏浅底
        sectionText: 'FF9A3412', // 分区文字色
        border: 'FFCBD5E1'
      }
    : {
        primary: 'FF1E3A8A',     // 深海蓝主标题
        header: 'FF2563EB',      // 表头蓝
        subBg: 'FFEFF6FF',       // 浅蓝副标题底色
        sectionBg: 'FFDBEAFE',   // 分区栏浅蓝
        sectionText: 'FF1E3A8A', // 分区文字色
        border: 'FFCBD5E1'
      };

  const fonts = [];
  const fills = [
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>'
  ];
  const borders = [];
  const cellXfs = [];

  function addFont({ sz = 10, bold = false, color = 'FF0F172A' } = {}) {
    const id = fonts.length;
    fonts.push(
      `<font>${bold ? '<b/>' : ''}<sz val="${sz}"/><color rgb="${color}"/><name val="Microsoft YaHei"/><charset val="134"/></font>`
    );
    return id;
  }

  function addFill(argb) {
    const id = fills.length;
    fills.push(
      `<fill><patternFill patternType="solid"><fgColor rgb="${argb}"/><bgColor indexed="64"/></patternFill></fill>`
    );
    return id;
  }

  function sideXml(tag, spec) {
    if (!spec) return `<${tag}/>`;
    return `<${tag} style="${spec.style || 'thin'}"><color rgb="${spec.color || theme.border}"/></${tag}>`;
  }

  function addBorder({ left = null, right = null, top = null, bottom = null } = {}) {
    const id = borders.length;
    borders.push(
      `<border>${sideXml('left', left)}${sideXml('right', right)}${sideXml('top', top)}${sideXml('bottom', bottom)}<diagonal/></border>`
    );
    return id;
  }

  function addXf({ numFmtId = 0, fontId = 0, fillId = 0, borderId = 0, hAlign = 'left', vAlign = 'center', wrapText = false } = {}) {
    const id = cellXfs.length;
    const applyNum = numFmtId !== 0 ? ' applyNumberFormat="1"' : '';
    const applyFill = fillId !== 0 ? ' applyFill="1"' : '';
    const applyBorder = borderId !== 0 ? ' applyBorder="1"' : '';
    const wrapAttr = wrapText ? ' wrapText="1"' : '';
    cellXfs.push(
      `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"${applyNum} applyFont="1"${applyFill}${applyBorder} applyAlignment="1"><alignment horizontal="${hAlign}" vertical="${vAlign}"${wrapAttr}/></xf>`
    );
    return id;
  }

  // 字体定义
  const fBase = addFont({ sz: 10, color: 'FF0F172A' });
  const fBold = addFont({ sz: 10, bold: true, color: 'FF0F172A' });
  const fTitle = addFont({ sz: 16, bold: true, color: 'FFFFFFFF' });
  const fSub = addFont({ sz: 10, color: 'FF334155' });
  const fHeader = addFont({ sz: 10, bold: true, color: 'FFFFFFFF' });
  const fSection = addFont({ sz: 11, bold: true, color: theme.sectionText });
  const fCardLabel = addFont({ sz: 9, bold: true, color: 'FF475569' });
  const fCardLabelGreen = addFont({ sz: 9, bold: true, color: 'FF166534' });
  const fCardLabelRed = addFont({ sz: 9, bold: true, color: 'FF991B1B' });
  const fKpiDark = addFont({ sz: 14, bold: true, color: 'FF0F172A' });
  const fKpiRed = addFont({ sz: 14, bold: true, color: 'FFDC2626' });
  const fKpiGreen = addFont({ sz: 16, bold: true, color: 'FF15803D' });
  const fGreenBold = addFont({ sz: 10, bold: true, color: 'FF15803D' });
  const fRed = addFont({ sz: 10, color: 'FFDC2626' });
  const fRedBold = addFont({ sz: 10, bold: true, color: 'FF991B1B' });
  const fAmberBold = addFont({ sz: 10, bold: true, color: 'FFB45309' });
  const fCancelBold = addFont({ sz: 10, bold: true, color: 'FF9F1239' });
  const fMuted = addFont({ sz: 10, color: 'FF64748B' });
  const fNote = addFont({ sz: 9, color: 'FF475569' });
  const fSign = addFont({ sz: 10, bold: true, color: 'FF1E293B' });

  // 填充定义（索引 0=none, 1=gray125，以下从索引 2 开始）
  const fillPrimary = addFill(theme.primary);
  const fillHeader = addFill(theme.header);
  const fillSub = addFill(theme.subBg);
  const fillSection = addFill(theme.sectionBg);
  const fillZebra = addFill('FFF8FAFC');
  const fillCard = addFill('FFF8FAFC');
  const fillGreenSoft = addFill('FFF0FDF4');
  const fillGreenTotal = addFill('FFDCFCE7');
  const fillRedSoft = addFill('FFFEF2F2');
  const fillRedCard = addFill('FFFEF2F2');
  const fillCancelSoft = addFill('FFF1F5F9');
  const fillTotal = addFill('FFF1F5F9');

  // 边框定义
  const bNone = addBorder();
  const thinGray = { style: 'thin', color: 'FFCBD5E1' };
  const thinGreen = { style: 'thin', color: 'FF86EFAC' };
  const thinRed = { style: 'thin', color: 'FFFCA5A5' };
  const medDark = { style: 'medium', color: theme.primary };
  const bThin = addBorder({ left: thinGray, right: thinGray, top: thinGray, bottom: thinGray });
  const bGreenBox = addBorder({ left: thinGreen, right: thinGreen, top: thinGreen, bottom: thinGreen });
  const bRedBox = addBorder({ left: thinRed, right: thinRed, top: thinRed, bottom: thinRed });
  const bCardTop = addBorder({ left: thinGray, right: thinGray, top: thinGray });
  const bCardBot = addBorder({ left: thinGray, right: thinGray, bottom: thinGray });
  const bCardGreenTop = addBorder({ left: thinGreen, right: thinGreen, top: thinGreen });
  const bCardGreenBot = addBorder({ left: thinGreen, right: thinGreen, bottom: thinGreen });
  const bCardRedTop = addBorder({ left: thinRed, right: thinRed, top: thinRed });
  const bCardRedBot = addBorder({ left: thinRed, right: thinRed, bottom: thinRed });
  const bTotal = addBorder({ left: thinGray, right: thinGray, top: medDark, bottom: medDark });

  // 默认 xf（索引 0 必须保留）
  const S = {};
  S.normal = addXf({ fontId: fBase });
  S.title = addXf({ fontId: fTitle, fillId: fillPrimary, borderId: bThin, hAlign: 'center', vAlign: 'center' });
  S.subtitle = addXf({ fontId: fSub, fillId: fillSub, borderId: bThin, hAlign: 'center', vAlign: 'center' });
  S.section = addXf({ fontId: fSection, fillId: fillSection, borderId: bThin, hAlign: 'left', vAlign: 'center' });
  S.header = addXf({ fontId: fHeader, fillId: fillHeader, borderId: bThin, hAlign: 'center', vAlign: 'center', wrapText: true });

  // KPI 卡片
  S.cardLabel = addXf({ fontId: fCardLabel, fillId: fillCard, borderId: bCardTop, hAlign: 'center', vAlign: 'center' });
  S.cardLabelRed = addXf({ fontId: fCardLabelRed, fillId: fillRedCard, borderId: bCardRedTop, hAlign: 'center', vAlign: 'center' });
  S.cardLabelGreen = addXf({ fontId: fCardLabelGreen, fillId: fillGreenSoft, borderId: bCardGreenTop, hAlign: 'center', vAlign: 'center' });
  S.cardInt = addXf({ numFmtId: 165, fontId: fKpiDark, fillId: fillCard, borderId: bCardBot, hAlign: 'center', vAlign: 'center' });
  S.cardText = addXf({ fontId: fKpiDark, fillId: fillCard, borderId: bCardBot, hAlign: 'center', vAlign: 'center', wrapText: true });
  S.cardTextSm = addXf({ fontId: fBold, fillId: fillCard, borderId: bCardBot, hAlign: 'center', vAlign: 'center', wrapText: true });
  S.cardYuan = addXf({ numFmtId: 166, fontId: fKpiDark, fillId: fillCard, borderId: bCardBot, hAlign: 'center', vAlign: 'center' });
  S.cardYuanRed = addXf({ numFmtId: 166, fontId: fKpiRed, fillId: fillRedCard, borderId: bCardRedBot, hAlign: 'center', vAlign: 'center' });
  S.cardYuanGreen = addXf({ numFmtId: 166, fontId: fKpiGreen, fillId: fillGreenSoft, borderId: bCardGreenBot, hAlign: 'center', vAlign: 'center' });

  // 通用表格单元格
  S.cell = addXf({ fontId: fBase, borderId: bThin, hAlign: 'left', vAlign: 'center' });
  S.cellZ = addXf({ fontId: fBase, fillId: fillZebra, borderId: bThin, hAlign: 'left', vAlign: 'center' });
  S.cellR = addXf({ fontId: fBase, fillId: fillRedSoft, borderId: bRedBox, hAlign: 'left', vAlign: 'center' });
  S.cellC = addXf({ fontId: fMuted, fillId: fillCancelSoft, borderId: bThin, hAlign: 'left', vAlign: 'center' });

  S.cellWrap = addXf({ fontId: fBase, borderId: bThin, hAlign: 'left', vAlign: 'center', wrapText: true });
  S.cellWrapZ = addXf({ fontId: fBase, fillId: fillZebra, borderId: bThin, hAlign: 'left', vAlign: 'center', wrapText: true });
  S.cellWrapR = addXf({ fontId: fBase, fillId: fillRedSoft, borderId: bRedBox, hAlign: 'left', vAlign: 'center', wrapText: true });
  S.cellWrapC = addXf({ fontId: fMuted, fillId: fillCancelSoft, borderId: bThin, hAlign: 'left', vAlign: 'center', wrapText: true });

  S.cellCenter = addXf({ fontId: fBase, borderId: bThin, hAlign: 'center', vAlign: 'center' });
  S.cellCenterZ = addXf({ fontId: fBase, fillId: fillZebra, borderId: bThin, hAlign: 'center', vAlign: 'center' });
  S.cellCenterR = addXf({ fontId: fBase, fillId: fillRedSoft, borderId: bRedBox, hAlign: 'center', vAlign: 'center' });
  S.cellCenterC = addXf({ fontId: fMuted, fillId: fillCancelSoft, borderId: bThin, hAlign: 'center', vAlign: 'center' });

  S.cellBold = addXf({ fontId: fBold, borderId: bThin, hAlign: 'left', vAlign: 'center' });
  S.cellBoldCenter = addXf({ fontId: fBold, borderId: bThin, hAlign: 'center', vAlign: 'center' });
  S.cellBoldCenterZ = addXf({ fontId: fBold, fillId: fillZebra, borderId: bThin, hAlign: 'center', vAlign: 'center' });
  S.cellBoldCenterR = addXf({ fontId: fBold, fillId: fillRedSoft, borderId: bRedBox, hAlign: 'center', vAlign: 'center' });
  S.cellBoldCenterC = addXf({ fontId: fMuted, fillId: fillCancelSoft, borderId: bThin, hAlign: 'center', vAlign: 'center' });

  // 长订单号（内置 @ 文本格式 numFmtId=49，防科学计数法）
  S.textCode = addXf({ numFmtId: 49, fontId: fBase, borderId: bThin, hAlign: 'left', vAlign: 'center' });
  S.textCodeZ = addXf({ numFmtId: 49, fontId: fBase, fillId: fillZebra, borderId: bThin, hAlign: 'left', vAlign: 'center' });
  S.textCodeR = addXf({ numFmtId: 49, fontId: fBase, fillId: fillRedSoft, borderId: bRedBox, hAlign: 'left', vAlign: 'center' });
  S.textCodeC = addXf({ numFmtId: 49, fontId: fMuted, fillId: fillCancelSoft, borderId: bThin, hAlign: 'left', vAlign: 'center' });

  // 整数
  S.intCenter = addXf({ numFmtId: 165, fontId: fBase, borderId: bThin, hAlign: 'center', vAlign: 'center' });
  S.intCenterZ = addXf({ numFmtId: 165, fontId: fBase, fillId: fillZebra, borderId: bThin, hAlign: 'center', vAlign: 'center' });
  S.intCenterR = addXf({ numFmtId: 165, fontId: fBase, fillId: fillRedSoft, borderId: bRedBox, hAlign: 'center', vAlign: 'center' });
  S.intCenterC = addXf({ numFmtId: 165, fontId: fMuted, fillId: fillCancelSoft, borderId: bThin, hAlign: 'center', vAlign: 'center' });

  // 金额（右对齐两位小数）
  S.money = addXf({ numFmtId: 164, fontId: fBase, borderId: bThin, hAlign: 'right', vAlign: 'center' });
  S.moneyZ = addXf({ numFmtId: 164, fontId: fBase, fillId: fillZebra, borderId: bThin, hAlign: 'right', vAlign: 'center' });
  S.moneyR = addXf({ numFmtId: 164, fontId: fRed, fillId: fillRedSoft, borderId: bRedBox, hAlign: 'right', vAlign: 'center' });
  S.moneyC = addXf({ numFmtId: 164, fontId: fMuted, fillId: fillCancelSoft, borderId: bThin, hAlign: 'right', vAlign: 'center' });
  S.moneyRed = addXf({ numFmtId: 164, fontId: fRed, borderId: bThin, hAlign: 'right', vAlign: 'center' });
  S.moneyGreenBold = addXf({ numFmtId: 164, fontId: fGreenBold, borderId: bThin, hAlign: 'right', vAlign: 'center' });

  // 订单状态色标
  S.stAccepted = addXf({ fontId: fGreenBold, fillId: fillGreenSoft, borderId: bGreenBox, hAlign: 'center', vAlign: 'center' });
  S.stRejected = addXf({ fontId: fRedBold, fillId: fillRedSoft, borderId: bRedBox, hAlign: 'center', vAlign: 'center' });
  S.stCancelled = addXf({ fontId: fCancelBold, fillId: fillCancelSoft, borderId: bThin, hAlign: 'center', vAlign: 'center' });
  S.stPending = addXf({ fontId: fAmberBold, fillId: fillSub, borderId: bThin, hAlign: 'center', vAlign: 'center' });

  // 合计行
  S.totLabel = addXf({ fontId: fBold, fillId: fillTotal, borderId: bTotal, hAlign: 'center', vAlign: 'center' });
  S.totLabelLeft = addXf({ fontId: fBold, fillId: fillTotal, borderId: bTotal, hAlign: 'left', vAlign: 'center' });
  S.totInt = addXf({ numFmtId: 165, fontId: fBold, fillId: fillTotal, borderId: bTotal, hAlign: 'center', vAlign: 'center' });
  S.totMoney = addXf({ numFmtId: 164, fontId: fBold, fillId: fillTotal, borderId: bTotal, hAlign: 'right', vAlign: 'center' });
  S.totMoneyRed = addXf({ numFmtId: 164, fontId: fRedBold, fillId: fillTotal, borderId: bTotal, hAlign: 'right', vAlign: 'center' });
  S.totYuanGreen = addXf({ numFmtId: 166, fontId: fGreenBold, fillId: fillGreenTotal, borderId: bTotal, hAlign: 'right', vAlign: 'center' });
  S.totEmpty = addXf({ fontId: fBold, fillId: fillTotal, borderId: bTotal, hAlign: 'center', vAlign: 'center' });

  // 提示、说明与签字栏
  S.emptyHint = addXf({ fontId: fMuted, borderId: bThin, hAlign: 'center', vAlign: 'center' });
  S.note = addXf({ fontId: fNote, fillId: fillSub, borderId: bThin, hAlign: 'left', vAlign: 'center', wrapText: true });
  S.sign = addXf({ fontId: fSign, borderId: bNone, hAlign: 'left', vAlign: 'center' });

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="3">' +
    '<numFmt numFmtId="164" formatCode="#,##0.00"/>' +
    '<numFmt numFmtId="165" formatCode="#,##0"/>' +
    '<numFmt numFmtId="166" formatCode="¥#,##0.00"/>' +
    '</numFmts>' +
    `<fonts count="${fonts.length}">${fonts.join('')}</fonts>` +
    `<fills count="${fills.length}">${fills.join('')}</fills>` +
    `<borders count="${borders.length}">${borders.join('')}</borders>` +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${cellXfs.length}">${cellXfs.join('')}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>';

  return { stylesXml, S };
}

/** 构造单元格 XML */
function cellStr(ref, styleId, text) {
  return `<c r="${ref}" s="${styleId}" t="inlineStr"><is><t xml:space="preserve">${escXml(text)}</t></is></c>`;
}

function cellNum(ref, styleId, value) {
  const num = Number(value);
  const safe = Number.isFinite(num) ? num : 0;
  return `<c r="${ref}" s="${styleId}"><v>${safe}</v></c>`;
}

function cellBlank(ref, styleId) {
  return `<c r="${ref}" s="${styleId}"/>`;
}

/** 写入合并单元格区域：左上角放内容，其余被覆盖格补齐同样式空单元格确保边框完整 */
function writeMergedCell(rowCells, merges, rIdx, cStart, cEnd, styleId, text, isNumeric) {
  const startRef = `${colLetter(cStart)}${rIdx}`;
  const endRef = `${colLetter(cEnd)}${rIdx}`;
  if (cEnd > cStart) {
    merges.push(`${startRef}:${endRef}`);
  }
  rowCells.push(isNumeric ? cellNum(startRef, styleId, text) : cellStr(startRef, styleId, text));
  for (let c = cStart + 1; c <= cEnd; c++) {
    rowCells.push(cellBlank(`${colLetter(c)}${rIdx}`, styleId));
  }
}

/** 组装单张 worksheet XML（严格遵守 ECMA-376 子元素顺序） */
function buildWorksheetXml({ colWidths, rowsXml, merges, freezeRows, orientation, fitToHeight }) {
  const colsXml = '<cols>' + colWidths.map((w, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`
  ).join('') + '</cols>';

  const paneXml = freezeRows > 0
    ? `<pane ySplit="${freezeRows}" topLeftCell="A${freezeRows + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${freezeRows + 1}" sqref="A${freezeRows + 1}"/>`
    : '';

  const mergeXml = merges.length > 0
    ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`
    : '';

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' +
    `<sheetViews><sheetView workbookViewId="0">${paneXml}</sheetView></sheetViews>` +
    '<sheetFormatPr defaultRowHeight="20"/>' +
    colsXml +
    `<sheetData>${rowsXml.join('')}</sheetData>` +
    mergeXml +
    '<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.25" footer="0.25"/>' +
    `<pageSetup paperSize="9" orientation="${orientation || 'portrait'}" fitToWidth="1" fitToHeight="${fitToHeight}"/>` +
    '</worksheet>'
  );
}

/** 构造行 XML */
function makeRow(rowNum, height, cells) {
  const htAttr = height ? ` ht="${height}" customHeight="1"` : '';
  return `<row r="${rowNum}"${htAttr}>${cells.join('')}</row>`;
}

/** 生成「月度结算单」工作表（6 列 A..F，A4 纵向一页签字版） */
function buildSettlementSheet(opts, S, counts) {
  const colWidths = [22, 16, 18, 16, 18, 22];
  const rowsXml = [];
  const merges = [];
  const byMerchant = (opts.settlement && Array.isArray(opts.settlement.by_merchant))
    ? opts.settlement.by_merchant
    : [];
  const tot = (opts.settlement && opts.settlement.totals)
    ? opts.settlement.totals
    : { accepted_count: 0, gross_amount_fen: 0, commission_amount_fen: 0, net_settlement_fen: 0 };

  // 大标题
  const brand = opts.brandName || '跨店点单';
  let titleText;
  if (opts.mode === 'merchant' || opts.merchantName) {
    titleText = `${brand} × ${opts.merchantName || opts.storeId || '合作商户'} 月度对账结算单`;
  } else {
    titleText = `${brand}专送 · 月度对账结算总单`;
  }

  let r = 1;
  const r1 = [];
  writeMergedCell(r1, merges, r, 0, 5, S.title, titleText, false);
  rowsXml.push(makeRow(r++, 36, r1));

  // 副标题
  const r2 = [];
  writeMergedCell(
    r2, merges, r, 0, 5, S.subtitle,
    `结算周期：${opts.periodLabel || '全部期间'}    ｜    导出时间：${opts.exportedAt || ''}（北京时间）`,
    false
  );
  rowsXml.push(makeRow(r++, 24, r2));

  // 空行
  rowsXml.push(makeRow(r++, 10, []));

  // 卡片标签行 & 核心数值行
  let rateText = opts.commissionLabel || '';
  if (!rateText) {
    if (byMerchant.length === 1) {
      rateText = byMerchant[0].commission_label || `${byMerchant[0].commission_rate || 0}%`;
    } else {
      rateText = '按商户规则';
    }
  }

  const rCardLbl = [
    cellStr(`A${r}`, S.cardLabel, '已接单笔数'),
    cellStr(`B${r}`, S.cardLabel, '拒单 / 取消 / 待接'),
    cellStr(`C${r}`, S.cardLabel, '已接单成交总额'),
    cellStr(`D${r}`, S.cardLabel, '抽成标准'),
    cellStr(`E${r}`, S.cardLabelRed, '网吧抽成'),
    cellStr(`F${r}`, S.cardLabelGreen, '抽成后实结金额')
  ];
  rowsXml.push(makeRow(r++, 24, rCardLbl));

  const rCardVal = [
    cellNum(`A${r}`, S.cardInt, tot.accepted_count || 0),
    cellStr(`B${r}`, S.cardTextSm, `拒${counts.rejected} / 取${counts.cancelled || 0} / 待${counts.pending}`),
    cellNum(`C${r}`, S.cardYuan, (tot.gross_amount_fen || 0) / 100),
    cellStr(`D${r}`, S.cardTextSm, rateText),
    cellNum(`E${r}`, S.cardYuanRed, (tot.commission_amount_fen || 0) / 100),
    cellNum(`F${r}`, S.cardYuanGreen, (tot.net_settlement_fen || 0) / 100)
  ];
  rowsXml.push(makeRow(r++, 34, rCardVal));

  // 空行
  rowsXml.push(makeRow(r++, 12, []));

  // 分区标题
  const rSec = [];
  writeMergedCell(
    rSec, merges, r, 0, 5, S.section,
    opts.mode === 'merchant' ? '本月结算核算明细' : '分商户月度抽成结算明细',
    false
  );
  rowsXml.push(makeRow(r++, 24, rSec));

  // 明细表头
  const headers = ['合作商户', '已接单笔数', '成交总额(元)', '抽成标准', '网吧抽成(元)', '抽成后应结(元)'];
  rowsXml.push(makeRow(r++, 26, headers.map((h, i) => cellStr(`${colLetter(i)}${r - 1}`, S.header, h))));

  // 商户结算行
  if (byMerchant.length === 0) {
    const rEmpty = [];
    writeMergedCell(rEmpty, merges, r, 0, 5, S.emptyHint, '当前周期内暂无已接单结算数据', false);
    rowsXml.push(makeRow(r++, 28, rEmpty));
  } else {
    byMerchant.forEach((m, idx) => {
      const isZ = idx % 2 === 1;
      rowsXml.push(makeRow(r++, 24, [
        cellStr(`A${r - 1}`, isZ ? S.cellZ : S.cell, m.merchant_name || m.store_id || ''),
        cellNum(`B${r - 1}`, isZ ? S.intCenterZ : S.intCenter, m.accepted_count || 0),
        cellNum(`C${r - 1}`, isZ ? S.moneyZ : S.money, (m.gross_amount_fen || 0) / 100),
        cellStr(`D${r - 1}`, isZ ? S.cellCenterZ : S.cellCenter, m.commission_label || `${m.commission_rate || 0}%`),
        cellNum(`E${r - 1}`, S.moneyRed, (m.commission_amount_fen || 0) / 100),
        cellNum(`F${r - 1}`, S.moneyGreenBold, (m.net_settlement_fen || 0) / 100)
      ]));
    });
  }

  // 合计行
  rowsXml.push(makeRow(r++, 28, [
    cellStr(`A${r - 1}`, S.totLabel, '合计'),
    cellNum(`B${r - 1}`, S.totInt, tot.accepted_count || 0),
    cellNum(`C${r - 1}`, S.totMoney, (tot.gross_amount_fen || 0) / 100),
    cellStr(`D${r - 1}`, S.totLabel, '-'),
    cellNum(`E${r - 1}`, S.totMoneyRed, (tot.commission_amount_fen || 0) / 100),
    cellNum(`F${r - 1}`, S.totYuanGreen, (tot.net_settlement_fen || 0) / 100)
  ]));

  // 空行 + 结算说明 + 签字栏
  rowsXml.push(makeRow(r++, 14, []));
  const rNote = [];
  writeMergedCell(
    rNote, merges, r, 0, 5, S.note,
    '结算说明：仅统计状态为「已接单」的成交订单，已拒单、已取消与待接单不计入结算金额。',
    false
  );
  rowsXml.push(makeRow(r++, 24, rNote));

  rowsXml.push(makeRow(r++, 18, []));

  const rSig1 = [];
  writeMergedCell(rSig1, merges, r, 0, 2, S.sign, `${brand}核对签字：________________________`, false);
  writeMergedCell(rSig1, merges, r, 3, 5, S.sign, '合作商户核对签字：________________________', false);
  rowsXml.push(makeRow(r++, 28, rSig1));

  const rSig2 = [];
  writeMergedCell(rSig2, merges, r, 0, 2, S.sign, '结算确认日期：________ 年 ____ 月 ____ 日', false);
  writeMergedCell(rSig2, merges, r, 3, 5, S.sign, '盖章 / 备注：______________________________', false);
  rowsXml.push(makeRow(r++, 28, rSig2));

  return buildWorksheetXml({
    colWidths,
    rowsXml,
    merges,
    freezeRows: 0,
    orientation: 'portrait',
    fitToHeight: 1
  });
}

/** 生成「菜品销量汇总」工作表（4 列 A..D，冻结前 2 行） */
function buildDishStatsSheet(opts, S) {
  const colWidths = [10, 36, 14, 18];
  const rowsXml = [];
  const merges = [];
  const dishStats = Array.isArray(opts.dishStats) ? opts.dishStats : [];

  let r = 1;
  const r1 = [];
  writeMergedCell(
    r1, merges, r, 0, 3, S.title,
    `菜品销量汇总（仅统计已接单） — ${opts.periodLabel || '全部期间'}`,
    false
  );
  rowsXml.push(makeRow(r++, 30, r1));

  const headers = ['序号', '菜品名称', '成交份数', '成交金额(元)'];
  rowsXml.push(makeRow(r++, 25, headers.map((h, i) => cellStr(`${colLetter(i)}${r - 1}`, S.header, h))));

  let totalQty = 0;
  let totalFen = 0;

  if (dishStats.length === 0) {
    const rEmpty = [];
    writeMergedCell(rEmpty, merges, r, 0, 3, S.emptyHint, '当前周期内暂无已接单菜品', false);
    rowsXml.push(makeRow(r++, 28, rEmpty));
  } else {
    dishStats.forEach((d, idx) => {
      const isZ = idx % 2 === 1;
      const qty = Math.max(0, parseInt(d.qty, 10) || 0);
      const amtFen = Math.round(Number(d.amount_fen || 0));
      totalQty += qty;
      totalFen += amtFen;
      rowsXml.push(makeRow(r++, 22, [
        cellNum(`A${r - 1}`, isZ ? S.intCenterZ : S.intCenter, idx + 1),
        cellStr(`B${r - 1}`, isZ ? S.cellZ : S.cell, d.name || ''),
        cellNum(`C${r - 1}`, isZ ? S.intCenterZ : S.intCenter, qty),
        cellNum(`D${r - 1}`, isZ ? S.moneyZ : S.money, amtFen / 100)
      ]));
    });
  }

  rowsXml.push(makeRow(r++, 26, [
    cellStr(`A${r - 1}`, S.totLabel, '合计'),
    cellStr(`B${r - 1}`, S.totLabelLeft, `共 ${dishStats.length} 种菜品`),
    cellNum(`C${r - 1}`, S.totInt, totalQty),
    cellNum(`D${r - 1}`, S.totMoney, totalFen / 100)
  ]));

  return buildWorksheetXml({
    colWidths,
    rowsXml,
    merges,
    freezeRows: 2,
    orientation: 'portrait',
    fitToHeight: 0
  });
}

/** 生成「订单明细」工作表（商户端 8 列 / 老板端 10 列，冻结首行，A4 横向） */
function buildOrderDetailSheet(opts, S, counts) {
  const isMerchant = opts.mode === 'merchant';
  const orders = Array.isArray(opts.orders) ? opts.orders : [];
  const fmtDt = typeof opts.formatDateTime === 'function' ? opts.formatDateTime : (s) => String(s || '');
  const fmtSrc = typeof opts.formatSourceStoreName === 'function' ? opts.formatSourceStoreName : (s) => String(s || '');
  const statusMap = { Accepted: '已接单', Rejected: '已拒单', Cancelled: '已取消', Pending: '待接单', Timeout: '超时' };

  const colWidths = isMerchant
    ? [20, 28, 12, 10, 44, 13, 11, 26]
    : [20, 28, 12, 10, 14, 42, 13, 13, 11, 26];

  const headers = isMerchant
    ? ['下单时间', '订单号', '来源', '机位', '菜品明细（含口味）', '金额(元)', '状态', '备注 / 拒单或取消原因']
    : ['下单时间', '订单号', '来源门店', '机位', '合作商户', '菜品明细（含口味）', '预计出餐(分)', '金额(元)', '状态', '备注 / 拒单或取消原因'];

  const rowsXml = [];
  const merges = [];
  let r = 1;

  rowsXml.push(makeRow(r++, 26, headers.map((h, i) => cellStr(`${colLetter(i)}${r - 1}`, S.header, h))));

  if (orders.length === 0) {
    const rEmpty = [];
    writeMergedCell(rEmpty, merges, r, 0, headers.length - 1, S.emptyHint, '当前筛选条件下暂无订单记录', false);
    rowsXml.push(makeRow(r++, 28, rEmpty));
  } else {
    orders.forEach((o, idx) => {
      const isRejected = o.status === 'Rejected';
      const isCancelled = o.status === 'Cancelled';
      const isZ = !isRejected && !isCancelled && (idx % 2 === 1);

      const itemsText = (o.items || [])
        .map((it) => `${it.name || ''}×${it.amount || 1}`)
        .join('\n');
      const noteParts = [];
      if (o.split_total && Number(o.split_total) > 1) {
        noteParts.push(`[合单 ${o.split_index || 1}/${o.split_total}${o.parent_order_sn ? ' · 原单:' + o.parent_order_sn : ''}]`);
      }
      if (o.remark) noteParts.push(String(o.remark));
      if (isCancelled) {
        noteParts.push(`取消：${o.cancel_reason || '前台取消订单'}`);
      } else if (o.reject_reason) {
        noteParts.push(`拒单：${o.reject_reason}`);
      }
      const noteText = noteParts.join(' | ');
      const yuan = Math.round(Number(o.total_amount_fen || 0)) / 100;
      const stText = statusMap[o.status] || o.status || '';
      const stStyle = o.status === 'Accepted'
        ? S.stAccepted
        : (isRejected ? S.stRejected : (isCancelled ? S.stCancelled : S.stPending));

      const sCenter = isRejected ? S.cellCenterR : (isCancelled ? S.cellCenterC : (isZ ? S.cellCenterZ : S.cellCenter));
      const sBoldCenter = isRejected ? S.cellBoldCenterR : (isCancelled ? S.cellBoldCenterC : (isZ ? S.cellBoldCenterZ : S.cellBoldCenter));
      const sCode = isRejected ? S.textCodeR : (isCancelled ? S.textCodeC : (isZ ? S.textCodeZ : S.textCode));
      const sWrap = isRejected ? S.cellWrapR : (isCancelled ? S.cellWrapC : (isZ ? S.cellWrapZ : S.cellWrap));
      const sMoney = isRejected ? S.moneyR : (isCancelled ? S.moneyC : (isZ ? S.moneyZ : S.money));
      const sInt = isRejected ? S.intCenterR : (isCancelled ? S.intCenterC : (isZ ? S.intCenterZ : S.intCenter));

      const rowNum = r;
      if (isMerchant) {
        const rh = estimateRowHeight([
          [itemsText, colWidths[4]],
          [noteText, colWidths[7]]
        ], 22);
        rowsXml.push(makeRow(rowNum, rh, [
          cellStr(`A${rowNum}`, sCenter, fmtDt(o.created_at)),
          cellStr(`B${rowNum}`, sCode, String(o.order_sn || '')),
          cellStr(`C${rowNum}`, sCenter, fmtSrc(o.source_store_id)),
          cellStr(`D${rowNum}`, sBoldCenter, o.computer_name || '吧台'),
          cellStr(`E${rowNum}`, sWrap, itemsText),
          cellNum(`F${rowNum}`, sMoney, yuan),
          cellStr(`G${rowNum}`, stStyle, stText),
          cellStr(`H${rowNum}`, sWrap, noteText)
        ]));
      } else {
        const rh = estimateRowHeight([
          [itemsText, colWidths[5]],
          [noteText, colWidths[9]]
        ], 22);
        rowsXml.push(makeRow(rowNum, rh, [
          cellStr(`A${rowNum}`, sCenter, fmtDt(o.created_at)),
          cellStr(`B${rowNum}`, sCode, String(o.order_sn || '')),
          cellStr(`C${rowNum}`, sCenter, fmtSrc(o.source_store_id)),
          cellStr(`D${rowNum}`, sBoldCenter, o.computer_name || '吧台'),
          cellStr(`E${rowNum}`, sCenter, o.merchant_name || o.target_store_id || ''),
          cellStr(`F${rowNum}`, sWrap, itemsText),
          o.estimated_prep_minutes
            ? cellNum(`G${rowNum}`, sInt, Number(o.estimated_prep_minutes))
            : cellStr(`G${rowNum}`, sCenter, '-'),
          cellNum(`H${rowNum}`, sMoney, yuan),
          cellStr(`I${rowNum}`, stStyle, stText),
          cellStr(`J${rowNum}`, sWrap, noteText)
        ]));
      }
      r++;
    });
  }

  // 底部合计行：仅统计已接单成交额，避免拒单金额混入误导财务核对
  const moneyColIdx = isMerchant ? 5 : 7;
  const rTot = [];
  const labelText = `已接单成交合计（已接单 ${counts.accepted} 笔 / 筛选总计 ${orders.length} 笔，已剔除拒单、已取消与待接单）`;
  writeMergedCell(rTot, merges, r, 0, moneyColIdx - 1, S.totLabelLeft, labelText, false);
  rTot.push(cellNum(`${colLetter(moneyColIdx)}${r}`, S.totYuanGreen, counts.acceptedFen / 100));
  for (let c = moneyColIdx + 1; c < headers.length; c++) {
    rTot.push(cellBlank(`${colLetter(c)}${r}`, S.totEmpty));
  }
  rowsXml.push(makeRow(r++, 26, rTot));

  return buildWorksheetXml({
    colWidths,
    rowsXml,
    merges,
    freezeRows: 1,
    orientation: 'landscape',
    fitToHeight: 0
  });
}

/**
 * 导出标准三工作表 .xlsx 文件 Buffer
 * @param {object} opts
 * @returns {Buffer}
 */
function buildOrdersXlsxBuffer(opts) {
  const mode = opts.mode === 'merchant' ? 'merchant' : 'admin';
  const orders = Array.isArray(opts.orders) ? opts.orders : [];

  let accepted = 0;
  let rejected = 0;
  let cancelled = 0;
  let pending = 0;
  let acceptedFen = 0;
  for (const o of orders) {
    if (o.status === 'Accepted') {
      accepted++;
      acceptedFen += Math.round(Number(o.total_amount_fen || 0));
    } else if (o.status === 'Rejected') {
      rejected++;
    } else if (o.status === 'Cancelled') {
      cancelled++;
    } else {
      pending++;
    }
  }
  const counts = { accepted, rejected, cancelled, pending, acceptedFen };

  const { stylesXml, S } = createStyles(mode);
  const sheet1Xml = buildSettlementSheet(opts, S, counts);
  const sheet2Xml = buildDishStatsSheet(opts, S);
  const sheet3Xml = buildOrderDetailSheet(opts, S, counts);

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>';

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets>' +
    '<sheet name="月度结算单" sheetId="1" r:id="rId1"/>' +
    '<sheet name="菜品销量汇总" sheetId="2" r:id="rId2"/>' +
    '<sheet name="订单明细" sheetId="3" r:id="rId3"/>' +
    '</sheets>' +
    '</workbook>';

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>' +
    '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';

  return buildZip([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheet1Xml },
    { name: 'xl/worksheets/sheet2.xml', data: sheet2Xml },
    { name: 'xl/worksheets/sheet3.xml', data: sheet3Xml }
  ]);
}

module.exports = {
  buildOrdersXlsxBuffer,
  buildZip
};
