export interface TextSegment {
  id: string;
  text: string;
  order: number;
  /**
   * 行内 token 指纹（T1）：段文本里的 `{{n}}` 分别对应哪个词。
   *
   * **它必须跟着段落一起走**：本层有"页内文本去重"（`index.ts` 的 `membersByText`），
   * 而带占位符之后**字面相同的段文本不再等价**——`Call {{1}} once` 在 `useEffect` 与
   * `useLayoutEffect` 两段上逐字相同，按文本归并会把两段并成一个请求，第二段拿到
   * 第一段的译文（与"缓存键漏 token"是同一类静默错译，只是发生在更早的一层）。
   * 这里只当它是个不透明字符串：本层不认识 token，只负责把它原样带回。
   */
  tokenSignature?: string;
}

export interface BatchOptions {
  /** 一批内所有段落的总字符上限（含每段的编号包装开销） */
  maxBatchChars: number;
  /** 一批内最多几段，避免一次塞进几十个碎句 */
  maxSegmentsPerBatch: number;
}

/**
 * 每段在真实载荷里除正文外还要多出编号包装（`<<<n>>>` 与数组分隔符）的固定开销，
 * 预算按「正文 + 开销」计，避免贴边的批次真实长度越过上限。
 */
const PER_SEGMENT_OVERHEAD = 8;

/**
 * 按 DOM 顺序把相邻段落合并成批次。
 * 单段自身超过 maxBatchChars 时独占一批——正常路径不做段内切分，
 * 段内切分只发生在引擎报"文本过长"的降级路径
 * （见 units/wu3，待建的 src/background/scheduler.ts）。
 */
export function planBatches(segments: TextSegment[], options: BatchOptions): TextSegment[][] {
  const batches: TextSegment[][] = [];
  let current: TextSegment[] = [];
  let currentChars = 0;

  const flush = () => {
    if (current.length > 0) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
  };

  for (const segment of segments) {
    const cost = segment.text.length + PER_SEGMENT_OVERHEAD;
    if (cost > options.maxBatchChars) {
      flush();
      batches.push([segment]);
      continue;
    }
    const wouldExceedChars = currentChars + cost > options.maxBatchChars;
    const wouldExceedCount = current.length >= options.maxSegmentsPerBatch;
    if (current.length > 0 && (wouldExceedChars || wouldExceedCount)) flush();
    current.push(segment);
    currentChars += cost;
  }
  flush();
  return batches;
}

/**
 * 句末标点连同其后的空白一起归属前一片段（'One. Two.' → 'One. ' + 'Two.'）。
 * 每次现取一个新实例：带 g 的正则自带可变 lastIndex，
 * 模块级共享会让「切分结果」取决于调用点有没有记得重置它。
 */
function sentenceBoundary(): RegExp {
  return /[。！？；!?;]\s*|\.(?=\s|$)\s*/g;
}

/**
 * 切点是不是把一个码点劈成了两半（UTF-16 代理对）。
 *
 * 为什么要在意：`slice` 按**码元**数切，而 emoji、扩展 B 区汉字、部分数学符号都是两个
 * 码元。切在中间时前半片以孤立高位代理结尾、后半片以孤立低位代理开头——两片各自都不是
 * 合法字符串。`joinPieces` 对非 CJK 目标是**用空格拼**的，于是那对代理再也拼不回去，
 * 送出去的是一段乱码（JSON 里是两个 `\ud83d` 转义），译回来的句子中间多一块豆腐。
 */
function splitsSurrogatePair(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) return false;
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/**
 * 把超长文本按句子边界切成不超过 maxLen 的片段。
 * 单句本身超过 maxLen 时硬切，保证输出片段一定不超限——**唯一的例外是切点落在代理对中间**：
 * 那时宁可少切一个码元（maxLen 退化成 1 时反过来多带一个），也不把一个字符劈成两半。
 * maxLen 必须是不小于 1 的有限数，否则窗口无法推进（死循环 + 无限切片）。
 */
export function splitBySentence(text: string, maxLen: number): string[] {
  if (!Number.isFinite(maxLen) || maxLen < 1) {
    throw new RangeError(`splitBySentence 的 maxLen 必须是不小于 1 的有限数，收到 ${String(maxLen)}`);
  }
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > maxLen) {
    const chunk = rest.slice(0, maxLen);
    const boundary = sentenceBoundary();
    let cut = -1;
    let match = boundary.exec(chunk);
    while (match !== null) {
      cut = match.index + match[0].length;
      match = boundary.exec(chunk);
    }
    if (cut <= 0) cut = maxLen;
    // 句子边界永远是标点（BMP 单码元），所以只有硬切那条路会切进代理对。
    // `cut > 1` 时退一个码元；`cut === 1` 时退到 0 会让窗口无法推进（死循环），
    // 只能反过来把这一个完整字符带走——那是 maxLen=1 的退化情形，生产路径取不到（下限 200）。
    if (splitsSurrogatePair(rest, cut)) cut = cut > 1 ? cut - 1 : 2;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) pieces.push(rest);
  return pieces;
}

const CJK_TARGET = /^(zh|ja|ko)/;

/** 把降级切分后分别翻译的片段拼回一段。中文不加空格，英文加。 */
export function joinPieces(pieces: string[], targetLang: string): string {
  const separator = CJK_TARGET.test(targetLang) ? '' : ' ';
  return pieces
    .map((piece) => piece.trim())
    .filter((piece) => piece.length > 0)
    .join(separator);
}
