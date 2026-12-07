/**
 * 长度定界防注入信封编解码器。
 *
 * 采用「正文在前 + 尾置长度定界标签」格式：
 * `<nexus-message from="arch-agy" peerId="peer-1" msgId="msg-1" length="42"/>`
 * - 正文在前，保留目标 Harness 对首字符 `/` 斜杠命令的识别；
 * - 末尾按 UTF-8 精确字节长度切片，免疫正文内部出现伪造 `<nexus-message .../>` 标签的注入攻击。
 */

export interface NexusEnvelopeInput {
  fromAlias: string;
  fromPeerId: string;
  msgId: string;
  body: string;
}

export interface DecodedNexusEnvelope extends NexusEnvelopeInput {
  byteLength: number;
}

const TRAILER_PATTERN =
  /<nexus-message\s+from="([^"]*)"\s+peerId="([^"]*)"\s+msgId="([^"]*)"\s+length="(\d+)"\s*\/>\s*$/;

function escapeAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function unescapeAttr(value: string): string {
  return value
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&');
}

/** 编码单条协作消息为尾置长度定界信封。 */
export function encodeNexusEnvelope(item: NexusEnvelopeInput): string {
  const byteLength = Buffer.byteLength(item.body, 'utf8');
  const tag =
    `<nexus-message from="${escapeAttr(item.fromAlias)}" `
    + `peerId="${escapeAttr(item.fromPeerId)}" `
    + `msgId="${escapeAttr(item.msgId)}" `
    + `length="${byteLength}"/>`;
  return item.body.length > 0 ? `${item.body}\n${tag}` : tag;
}

/** 按投递顺序编码一个批次的多条协作消息。 */
export function encodeNexusBatch(items: readonly NexusEnvelopeInput[]): string {
  return items.map(encodeNexusEnvelope).join('\n\n');
}

/**
 * 从合批文本末尾逆向精确解析全部 `<nexus-message ... length="N"/>` 信封。
 * 若尾部无信封标签，或某段声明长度超出可用前缀字节，则将未解析的前缀整体作为普通消息或抛出格式错误。
 */
export function decodeNexusEnvelopes(rawText: string): {
  envelopes: DecodedNexusEnvelope[];
  leadingText: string;
} {
  const envelopes: DecodedNexusEnvelope[] = [];
  let cursor = rawText;

  while (cursor.length > 0) {
    const trimmed = cursor.trimEnd();
    const match = TRAILER_PATTERN.exec(trimmed);
    if (!match) {
      break;
    }

    const [fullTag, rawFrom, rawPeerId, rawMsgId, rawLen] = match;
    const byteLength = Number.parseInt(rawLen, 10);
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
      throw new Error(`无效的 nexus-message length 属性：${rawLen}`);
    }

    // 标签前允许有一个分隔换行 `\n`（body 非空时附加）。
    let bodyEndChar = match.index;
    if (byteLength > 0 && bodyEndChar > 0 && trimmed[bodyEndChar - 1] === '\n') {
      bodyEndChar -= 1;
    }

    const prefixBuf = Buffer.from(trimmed.slice(0, bodyEndChar), 'utf8');
    if (byteLength > prefixBuf.length) {
      throw new Error(
        `nexus-message 信封长度越界：声明 ${byteLength} 字节，实际仅剩 ${prefixBuf.length} 字节`,
      );
    }

    const bodyStartByte = prefixBuf.length - byteLength;
    const body = prefixBuf.subarray(bodyStartByte).toString('utf8');
    const restPrefix = prefixBuf.subarray(0, bodyStartByte).toString('utf8');

    envelopes.unshift({
      fromAlias: unescapeAttr(rawFrom),
      fromPeerId: unescapeAttr(rawPeerId),
      msgId: unescapeAttr(rawMsgId),
      body,
      byteLength,
    });

    // 剥离批次间的 `\n\n` 分隔符以便继续逆向匹配上一条。
    cursor = restPrefix.replace(/\n+$/, '');
  }

  return {
    envelopes,
    leadingText: cursor,
  };
}
