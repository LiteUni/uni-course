import { Buffer } from 'node:buffer'
import { Worker } from 'node:worker_threads'

export interface MathVerificationResult {
  passed: boolean
  computed: Record<string, unknown>
  error?: string
}

export interface MathSandboxOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

const defaultTimeoutMs = 1500
const maxTimeoutMs = 5000
const maxCodeBytes = 64 * 1024
const maxOutputBytes = 256 * 1024

const workerResourceLimits = {
  maxOldGenerationSizeMb: 32,
  maxYoungGenerationSizeMb: 8,
  codeRangeSizeMb: 8,
  stackSizeMb: 2,
}

const vmSetupScript = `(function() {
  const _Object = Object;
  const _Array = Array;
  const _Number = Number;
  const _Math = Math;
  const _Error = Error;
  const _TypeError = TypeError;
  const _String = String;
  const _JSON_stringify = JSON.stringify;
  const _isArray = Array.isArray;
  const _isFinite = Number.isFinite;
  const _keys = Object.keys;
  const _defineProperty = Object.defineProperty;
  const _freeze = Object.freeze;
  const _create = Object.create;

  const computed = _create(null);

  function isUnsafeKey(k) {
    return k === '__proto__' || k === 'constructor' || k === 'prototype';
  }

  function toErrorMessage(err) {
    try {
      return err && typeof err === 'object' && 'message' in err ? _String(err.message) : _String(err);
    } catch {
      return 'Verification error';
    }
  }

  function setComputed(key, value) {
    const k = _String(key);
    if (isUnsafeKey(k)) {
      return;
    }
    _defineProperty(computed, k, {
      value: value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  function sanitizeValue(value, depth, state) {
    if (value === null || value === undefined) {
      return undefined;
    }
    const t = typeof value;
    if (t === 'boolean' || t === 'string') {
      return value;
    }
    if (t === 'number') {
      return _isFinite(value) ? value : null;
    }
    if (t !== 'object') {
      return undefined;
    }
    if (depth >= 8 || state.count >= 512) {
      return null;
    }
    state.count += 1;
    if (_isArray(value)) {
      const arr = [];
      const len = value.length < 256 ? value.length : 256;
      for (let i = 0; i < len; i += 1) {
        const item = sanitizeValue(value[i], depth + 1, state);
        arr.push(item === undefined ? null : item);
      }
      return arr;
    }
    const out = _create(null);
    const keys = _keys(value);
    const limit = keys.length < 256 ? keys.length : 256;
    for (let i = 0; i < limit; i += 1) {
      const k = keys[i];
      if (isUnsafeKey(k)) {
        continue;
      }
      const item = sanitizeValue(value[k], depth + 1, state);
      if (item !== undefined) {
        _defineProperty(out, k, {
          value: item,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  }

  globalThis.isFinite = _isFinite;
  globalThis.degToRad = function degToRad(deg) { return (deg * _Math.PI) / 180; };
  globalThis.radToDeg = function radToDeg(rad) { return (rad * 180) / _Math.PI; };
  globalThis.record = function record(key, value) { setComputed(key, value); };
  globalThis.assert = function assert(condition, message) {
    if (!condition) {
      throw new _Error(message === undefined ? 'Assertion failed' : _String(message));
    }
  };
  globalThis.assertClose = function assertClose(actual, expected, tolerance, label) {
    const tol = tolerance === undefined ? 1e-2 : tolerance;
    const lbl = label === undefined ? 'value' : _String(label);
    if (!_isFinite(actual) || !_isFinite(expected)) {
      throw new _TypeError(lbl + ' is not finite: actual=' + _String(actual) + ', expected=' + _String(expected));
    }
    const diff = _Math.abs(actual - expected);
    if (diff > tol) {
      throw new _Error(lbl + ' mismatch: actual=' + _String(actual) + ', expected=' + _String(expected) + ', diff=' + _String(diff) + ' > tol=' + _String(tol));
    }
    setComputed(lbl, actual);
  };

  _defineProperty(_Error, 'prepareStackTrace', {
    value: undefined,
    writable: false,
    configurable: false,
  });

  _freeze(_Object.prototype);
  _freeze(_Array.prototype);
  _freeze(_String.prototype);
  _freeze(_Number.prototype);
  _freeze(Boolean.prototype);
  _freeze(Function.prototype);
  _freeze(_Math);
  _freeze(JSON);

  return function runUserFunction(fn) {
    let passed = false;
    let error;
    try {
      const returnValue = fn();
      if (returnValue !== null && (typeof returnValue === 'object' || typeof returnValue === 'function') && typeof returnValue.then === 'function') {
        if (typeof returnValue.catch === 'function') {
          returnValue.catch(function() {});
        }
        throw new _Error('Async values are not supported in math sandbox');
      }
      if (returnValue !== null && typeof returnValue === 'object' && !_isArray(returnValue)) {
        const retKeys = _keys(returnValue);
        for (let i = 0; i < retKeys.length && i < 256; i += 1) {
          const k = retKeys[i];
          setComputed(k, returnValue[k]);
        }
      } else if (returnValue !== undefined) {
        setComputed('returnValue', returnValue);
      }
      passed = true;
    } catch (err) {
      error = toErrorMessage(err);
    }
    let safeComputed = {};
    try {
      safeComputed = sanitizeValue(computed, 0, { count: 0 }) || {};
    } catch (serErr) {
      passed = false;
      error = toErrorMessage(serErr);
    }
    return _JSON_stringify({
      passed: passed,
      computed: safeComputed,
      error: error,
    });
  };
})()`

const workerEntryScript = `
const vm = require('node:vm');
const { parentPort, workerData } = require('node:worker_threads');

function executeInVm(code, timeoutMs) {
  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });
  const runUser = vm.runInContext(workerData.setupScript, context, { timeout: 500 });
  const userFn = vm.compileFunction(code, [], { parsingContext: context });
  Object.defineProperty(context, '__uniRun', {
    configurable: true,
    enumerable: false,
    writable: false,
    value: runUser,
  });
  Object.defineProperty(context, '__uniFn', {
    configurable: true,
    enumerable: false,
    writable: false,
    value: userFn,
  });
  return vm.runInContext(
    '(function() { const r = globalThis.__uniRun; const f = globalThis.__uniFn; delete globalThis.__uniRun; delete globalThis.__uniFn; return r(f); })()',
    context,
    { timeout: timeoutMs },
  );
}

let payload;
try {
  payload = executeInVm(workerData.code, workerData.timeoutMs);
} catch (error) {
  let safeMessage = 'Math sandbox execution failed';
  if (error instanceof Error) {
    try {
      const msg = error.message;
      if (typeof msg === 'string') {
        safeMessage = msg;
      }
    } catch {
      safeMessage = 'Math sandbox execution failed';
    }
  }
  payload = JSON.stringify({
    passed: false,
    computed: {},
    error: safeMessage,
  });
}

if (workerData.ctrlBuf && workerData.outBuf) {
  const ctrl = new Int32Array(workerData.ctrlBuf);
  const encoded = Buffer.from(payload, 'utf8');
  if (encoded.byteLength > workerData.outBuf.byteLength) {
    const overflow = Buffer.from(JSON.stringify({
      passed: false,
      computed: {},
      error: 'Verification output exceeds maximum size',
    }), 'utf8');
    new Uint8Array(workerData.outBuf).set(overflow);
    Atomics.store(ctrl, 1, overflow.byteLength);
  } else {
    new Uint8Array(workerData.outBuf).set(encoded);
    Atomics.store(ctrl, 1, encoded.byteLength);
  }
  Atomics.store(ctrl, 0, 1);
  Atomics.notify(ctrl, 0);
} else if (parentPort) {
  parentPort.postMessage(payload);
}
`

function normalizeTimeoutMs(options?: MathSandboxOptions): number {
  const raw = options?.timeoutMs
  if (raw === undefined || !Number.isFinite(raw)) {
    return defaultTimeoutMs
  }
  return Math.min(maxTimeoutMs, Math.max(50, Math.trunc(raw)))
}

function copySafeComputed(raw: unknown): Record<string, unknown> {
  const computed: Record<string, unknown> = {}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return computed
  }
  for (const [key, value] of Object.entries(raw)) {
    if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
      Object.defineProperty(computed, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
  }
  return computed
}

function parseSandboxPayload(rawJson: string): MathVerificationResult {
  if (Buffer.byteLength(rawJson, 'utf8') > maxOutputBytes) {
    return { passed: false, computed: {}, error: 'Verification output exceeds maximum size' }
  }
  const parsed = JSON.parse(rawJson) as { passed?: unknown; computed?: unknown; error?: unknown }
  const computed = copySafeComputed(parsed.computed)
  if (parsed.passed === true) {
    return { passed: true, computed }
  }
  return {
    passed: false,
    computed,
    error: typeof parsed.error === 'string' ? parsed.error : 'Verification failed',
  }
}

function precheckCode(code: string): MathVerificationResult | undefined {
  if (Buffer.byteLength(code, 'utf8') > maxCodeBytes) {
    return { passed: false, computed: {}, error: 'Verification code exceeds maximum length' }
  }
  return undefined
}

function createSandboxWorker(workerData: Record<string, unknown>): Worker {
  return new Worker(workerEntryScript, {
    eval: true,
    env: {},
    execArgv: [],
    resourceLimits: workerResourceLimits,
    workerData,
  })
}

export function verifyMathWithJs(code: string, options?: MathSandboxOptions): MathVerificationResult {
  const precheckError = precheckCode(code)
  if (precheckError) {
    return precheckError
  }

  const timeoutMs = normalizeTimeoutMs(options)
  const ctrlBuf = new SharedArrayBuffer(8)
  const outBuf = new SharedArrayBuffer(maxOutputBytes)
  const ctrl = new Int32Array(ctrlBuf)

  const worker = createSandboxWorker({
    setupScript: vmSetupScript,
    code,
    timeoutMs,
    ctrlBuf,
    outBuf,
  })

  try {
    // Allow brief worker startup overhead beyond the VM execution budget
    const waitStatus = Atomics.wait(ctrl, 0, 0, timeoutMs + 350)
    if (waitStatus === 'timed-out' || Atomics.load(ctrl, 0) !== 1) {
      return {
        passed: false,
        computed: {},
        error: `Script execution timed out or exceeded memory limit after ${timeoutMs}ms`,
      }
    }
    const byteLength = Atomics.load(ctrl, 1)
    if (byteLength <= 0 || byteLength > maxOutputBytes) {
      return { passed: false, computed: {}, error: 'Invalid sandbox response size' }
    }
    const rawJson = Buffer.from(outBuf, 0, byteLength).toString('utf8')
    return parseSandboxPayload(rawJson)
  } catch (error) {
    return {
      passed: false,
      computed: {},
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    void worker.terminate()
  }
}

export async function verifyMathWithJsAsync(
  code: string,
  options?: MathSandboxOptions,
): Promise<MathVerificationResult> {
  options?.signal?.throwIfAborted()

  const precheckError = precheckCode(code)
  if (precheckError) {
    return precheckError
  }

  const timeoutMs = normalizeTimeoutMs(options)

  return new Promise((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const worker = createSandboxWorker({
      setupScript: vmSetupScript,
      code,
      timeoutMs,
    })

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
      options?.signal?.removeEventListener('abort', onAbort)
      void worker.terminate()
    }

    const finish = (result: MathVerificationResult) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolve(result)
    }

    function onAbort() {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      const reason: unknown = options?.signal?.reason
      reject(reason instanceof Error ? reason : new Error('Math sandbox aborted'))
    }

    options?.signal?.addEventListener('abort', onAbort, { once: true })

    timer = setTimeout(() => {
      finish({
        passed: false,
        computed: {},
        error: `Script execution timed out after ${timeoutMs}ms`,
      })
    }, timeoutMs + 350)

    worker.on('message', (raw: unknown) => {
      if (typeof raw !== 'string') {
        finish({ passed: false, computed: {}, error: 'Invalid sandbox response payload' })
        return
      }
      try {
        finish(parseSandboxPayload(raw))
      } catch (error) {
        finish({
          passed: false,
          computed: {},
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })

    worker.on('error', (error: unknown) => {
      finish({
        passed: false,
        computed: {},
        error: error instanceof Error ? error.message : String(error),
      })
    })

    worker.on('exit', exitCode => {
      if (!settled) {
        finish({
          passed: false,
          computed: {},
          error: `Math sandbox worker exited unexpectedly (${exitCode})`,
        })
      }
    })
  })
}
