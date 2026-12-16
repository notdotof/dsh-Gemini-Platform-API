/**
 * Safe fixed-argument runner for the gcloud CLI.
 *
 * Only fixed, validated argv arrays reach the command line: every argument
 * must match SAFE_GCLOUD_ARG_PATTERN, so no spaces, quotes, or cmd.exe
 * metacharacters can arrive from a project id or any other value. On Windows
 * gcloud is a .cmd shim, so it runs through cmd.exe with the constant
 * `/d /s /c` pattern and a command line assembled from validated tokens.
 */

import { execFile } from 'node:child_process';
import { PROJECT_PATTERN } from './config.js';
import { GeminiError, truncateText } from './errors.js';

export const SAFE_GCLOUD_ARG_PATTERN = /^[A-Za-z0-9._:-]+$/;
export const GCLOUD_TIMEOUT_MS = 30000;
export const GCLOUD_PROBE_TIMEOUT_MS = 10000;
export const GCLOUD_DEFAULT_RUNNER_TIMEOUT_MS = 30000;

/** True when args is a non-empty array of shell-safe tokens. */
export function isSafeGcloudArgs(args) {
  return Array.isArray(args) && args.length > 0
    && args.every(arg => typeof arg === 'string' && SAFE_GCLOUD_ARG_PATTERN.test(arg));
}

/**
 * Run one fixed gcloud argv array. Resolves with stdout text; rejects with an
 * Error carrying bounded stderr detail, or a GeminiError with code ABORTED
 * when the caller's signal fired.
 *
 * @param {string[]} args fixed arguments, for example ['--version']
 * @param {{ signal?: AbortSignal, timeoutMs?: number, platform?: string, comspec?: string }} [options]
 * @returns {Promise<string>}
 */
export function runGcloudCommand(args, {
  signal,
  timeoutMs = GCLOUD_DEFAULT_RUNNER_TIMEOUT_MS,
  platform = process.platform,
  comspec = process.env.ComSpec || 'cmd.exe',
} = {}) {
  return new Promise((resolve, reject) => {
    if (!isSafeGcloudArgs(args)) {
      reject(new Error('Unsupported gcloud arguments.'));
      return;
    }
    const safeArgs = args;
    const options = {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
      signal,
    };
    const callback = (error, stdout, stderr) => {
      if (error) {
        if (signal?.aborted) {
          reject(new GeminiError('ABORTED', 'Gemini request was cancelled while running gcloud.'));
          return;
        }
        const detail = String(stderr ?? '').trim() || error.message || 'gcloud failed';
        reject(new Error(truncateText(detail, 300)));
        return;
      }
      resolve(String(stdout ?? ''));
    };
    if (platform === 'win32') {
      execFile(comspec, ['/d', '/s', '/c', `gcloud ${safeArgs.join(' ')}`], options, callback);
    } else {
      execFile('gcloud', safeArgs, options, callback);
    }
  });
}

/**
 * Best-effort `gcloud config get project` lookup. Returns undefined when
 * gcloud is missing, fails, is aborted, or prints "(unset)" / an invalid id.
 */
export async function lookupGcloudProject({ runGcloud = runGcloudCommand, signal, timeoutMs = GCLOUD_PROBE_TIMEOUT_MS } = {}) {
  try {
    const stdout = await runGcloud(['config', 'get', 'project'], { signal, timeoutMs });
    const line = String(stdout ?? '').split(/\r?\n/).map(value => value.trim()).find(Boolean) || '';
    if (!line || /^\(unset\)$/i.test(line) || !PROJECT_PATTERN.test(line)) return undefined;
    return line;
  } catch {
    return undefined;
  }
}

/**
 * Best-effort gcloud availability probe (`gcloud --version`). Never throws.
 * Returns { available, version? } where version is the first output line.
 */
export async function checkGcloud({ runGcloud = runGcloudCommand, signal, timeoutMs = GCLOUD_PROBE_TIMEOUT_MS } = {}) {
  try {
    const stdout = await runGcloud(['--version'], { signal, timeoutMs });
    const line = String(stdout ?? '').split(/\r?\n/).map(value => value.trim()).find(Boolean) || '';
    return line ? { available: true, version: truncateText(line, 80) } : { available: true };
  } catch {
    return { available: false };
  }
}
