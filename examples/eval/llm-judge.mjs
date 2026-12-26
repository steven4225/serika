import { generateText } from 'ai';

const JUDGE_SYSTEM = '你是严格的评测语义裁判。只根据给定的核对标准判断待评回复是否满足全部要求，不要脑补或宽容。只输出一行合法 JSON：{"pass":true或false,"reason":"不超过80字的简明中文理由"}，不要输出 Markdown 代码块或其他文字。';

function redactJudgeError(cause) {
  return String(cause?.message ?? cause)
    .replace(/(?:Bearer\s+|sk-|user_)[\w.\-=/+]{8,}/gi, '[REDACTED]')
    .replace(/((?:api[_ -]?key|authorization|token)["'\s:=]+)[^\s,;"']+/gi, '$1[REDACTED]')
    .slice(0, 300);
}

function safeTokenCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function parseJudgeJson(raw) {
  const outer = String(raw ?? '').trim();
  const fenced = outer.match(/^```(?:json)?\s+([\s\S]*?)\s*```$/i);
  if (!fenced && outer.startsWith('```')) {
    throw new Error('Truncated Markdown fence in judge output');
  }
  const candidate = (fenced ? fenced[1] : outer).trim();
  const parsed = JSON.parse(candidate);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Judge output must be a JSON object');
  }
  const keys = Object.keys(parsed);
  if (
    keys.length !== 2 ||
    !Object.hasOwn(parsed, 'pass') ||
    !Object.hasOwn(parsed, 'reason') ||
    typeof parsed.pass !== 'boolean' ||
    typeof parsed.reason !== 'string' ||
    !parsed.reason.trim()
  ) {
    throw new Error('Judge output must be {"pass": boolean, "reason": non-empty string}');
  }
  return { pass: parsed.pass, reason: parsed.reason.trim() };
}

export async function judgeSemanticReply({ model, modelInfo, question, reply, rubric, timeoutMs = 45_000 }) {
  let timer;
  try {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('Invalid judge timeoutMs');
    }
    if (
      typeof question !== 'string' || !question.trim() ||
      typeof rubric !== 'string' || !rubric.trim() ||
      typeof reply !== 'string' || !reply.trim()
    ) {
      throw new Error('Judge requires non-empty question, rubric, and reply');
    }
    const prompt = `【问题】\n${question}\n\n【核对标准】\n${rubric}\n\n【待评回复】\n${reply}`;
    const controller = new AbortController();
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('JUDGE_TIMEOUT');
        controller.abort(err);
        reject(err);
      }, timeoutMs);
    });
    const generation = generateText({
      model,
      system: JUDGE_SYSTEM,
      prompt,
      temperature: 0,
      maxOutputTokens: 200,
      abortSignal: controller.signal,
    });
    generation.catch(() => {});
    const response = await Promise.race([generation, timeoutPromise]);
    if (response.finishReason === 'length' || response.finishReason === 'error') {
      throw new Error(`Judge generation incomplete (${response.finishReason})`);
    }
    const verdict = parseJudgeJson(response.text);
    return {
      status: 'completed',
      pass: verdict.pass,
      reason: verdict.reason,
      model: modelInfo ?? null,
      usage: {
        inputTokens: safeTokenCount(response.usage?.inputTokens),
        outputTokens: safeTokenCount(response.usage?.outputTokens),
      },
    };
  } catch (error) {
    return {
      status: 'error',
      pass: false,
      reason: `JUDGE_ERROR: ${redactJudgeError(error)}`,
      model: modelInfo ?? null,
      usage: { inputTokens: null, outputTokens: null },
    };
  } finally {
    clearTimeout(timer);
  }
}
