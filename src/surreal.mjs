import { spawn } from 'node:child_process';
import { HctError } from './errors.mjs';

export const TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 8;
const CONFLICT = /conflict|can be retried|record .* already exists|index .* already contains/i;

const UNREACHABLE = /error sending request|connection refused|connect error/i;

export class StoreError extends HctError {
  constructor(message, brief = '待ち情報の保存先でエラー') {
    super(message);
    this.brief = brief;
  }
}

export function literal(value) {
  if (value === null || value === undefined) return 'NONE';
  if (value instanceof Date) return `<datetime>${literal(value.toISOString())}`;
  if (Array.isArray(value)) return `[${value.map(literal).join(', ')}]`;
  switch (typeof value) {
    case 'string':
      return value === '' ? '""' : `<string>encoding::base64::decode("${Buffer.from(value, 'utf8').toString('base64')}")`;
    case 'boolean':
      return String(value);
    case 'number':
      if (Number.isSafeInteger(value)) return String(value);
      break;
    case 'object':
      return `{ ${Object.entries(value).filter(([, child]) => child !== undefined).map(([key, child]) => {
        if (!/^[a-z][a-z0-9_]*$/.test(key)) throw new TypeError(`unsafe field name: ${JSON.stringify(key)}`);
        return `${key}: ${literal(child)}`;
      }).join(', ')} }`;
  }
  throw new TypeError(`unsupported value: ${typeof value}`);
}

export function surql(strings, ...values) {
  return strings.reduce((text, part, index) => text + literal(values[index - 1]) + part);
}

function execute(statements, { timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('agent-wait-graph-surreal', [], { cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new StoreError('待ち情報の保存先が応答しない', '待ち情報の保存先が応答しない'));
    }, timeout);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', error => {
      clearTimeout(timer);
      reject(new StoreError(`agent-wait-graph-surreal を実行できない: ${error.message}`, 'agent-wait-graph-surreal を実行できない'));
    });
    child.on('close', code => {
      clearTimeout(timer);
      let results = null;
      try { results = JSON.parse(stdout); } catch { results = null; }
      if (code === 0 && Array.isArray(results)) {
        resolve(results);
        return;
      }
      const reasons = Array.isArray(results) ? results.filter(result => typeof result === 'string') : [];
      const detail = [...reasons, stderr.trim().split('\n').at(-1).replace(/^\S+Z\s+ERROR\s+[\w:]+:\s*/, '')].filter(Boolean).join(' / ');
      reject(new StoreError(`待ち情報の保存先でエラー: ${detail || `終了コード ${code}`}`, UNREACHABLE.test(stderr) ? '待ち情報の保存先に接続できない' : undefined));
    });
    child.stdin.end(`${statements.map(statement => `${statement.replace(/\s*\n\s*/g, ' ').trim()};`).join(' ')}\n`);
  });
}

export const query = async (statement, options) => (await execute([statement], options))[0];

export async function transaction(statements, result) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const results = await execute(['BEGIN', ...statements, `RETURN ${result}`, 'COMMIT']);
      return results.at(-2);
    } catch (error) {
      if (attempt === MAX_ATTEMPTS || !CONFLICT.test(error.message)) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.random() * 40 * 2 ** attempt));
    }
  }
}
