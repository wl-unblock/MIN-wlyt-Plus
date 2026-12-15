'use strict';

/**
 * 取得元（プロバイダー）ごとの簡易サーキットブレーカー。
 *
 * wkt-Plus の server/wakame.js が持っていた「一定時間内に連続タイムアウトした
 * インスタンスを一定時間ブロックする」方式を、MIN-wlyt-Plus のレース型解決に
 * 合わせて共通化したもの。
 *
 * 目的:
 *   - 落ちている取得元に毎回タイムアウト分の待ち時間を払わない
 *   - 復旧した取得元は成功が記録されるとペナルティが減り、自然に復帰する
 *
 * 既定値は wkt-Plus と同じ:
 *   10 分以内に 5 回失敗 → 30 分ブロック
 */

const HEALTH_DEFAULTS = Object.freeze({
  failWindow: 10 * 60 * 1000,
  maxFailures: 5,
  blockDuration: 30 * 60 * 1000,
});

class ProviderHealth {
  constructor({ failWindow, maxFailures, blockDuration, now = () => Date.now() } = {}) {
    this.failWindow = failWindow ?? HEALTH_DEFAULTS.failWindow;
    this.maxFailures = maxFailures ?? HEALTH_DEFAULTS.maxFailures;
    this.blockDuration = blockDuration ?? HEALTH_DEFAULTS.blockDuration;
    this.now = now;
    this.entries = new Map();
  }

  /** ブロック期間中かどうか */
  isBlocked(key) {
    const entry = this.entries.get(key);
    if (!entry || !entry.blockedUntil) return false;
    if (entry.blockedUntil > this.now()) return true;
    // ブロック期間が過ぎたら失敗カウントもリセットして再挑戦させる
    entry.blockedUntil = 0;
    entry.fails = 0;
    entry.firstFailureAt = 0;
    return false;
  }

  /** 成功したら失敗カウントを 1 つ下げる（0 未満にしない） */
  recordSuccess(key) {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.fails = Math.max(0, entry.fails - 1);
    entry.lastSuccessAt = this.now();
    if (entry.fails === 0 && !entry.blockedUntil) {
      entry.firstFailureAt = 0;
    }
  }

  /** 失敗を記録し、条件を満たしたらブロックする */
  recordFailure(key, reason = '') {
    const now = this.now();
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { fails: 0, firstFailureAt: now, blockedUntil: 0 };
      this.entries.set(key, entry);
    }

    // 最初の失敗から failWindow 以上経過していたらカウントをやり直す
    if (!entry.firstFailureAt || now - entry.firstFailureAt > this.failWindow) {
      entry.fails = 1;
      entry.firstFailureAt = now;
    } else {
      entry.fails += 1;
    }
    entry.lastFailureAt = now;
    entry.lastError = String(reason || '').slice(0, 200);
    entry.totalFailures = (entry.totalFailures || 0) + 1;

    if (entry.fails >= this.maxFailures) {
      entry.blockedUntil = now + this.blockDuration;
      entry.blockedAt = now;
      entry.fails = 0;
      entry.firstFailureAt = 0;
    }
  }

  /** ブロック解除までの残りミリ秒（ブロック中でなければ 0） */
  remainingBlockMs(key) {
    const entry = this.entries.get(key);
    if (!entry || !entry.blockedUntil) return 0;
    return Math.max(0, entry.blockedUntil - this.now());
  }

  /** 状態を JSON 化できる形で返す（認証情報などは持たない） */
  status() {
    const out = {};
    for (const [key, entry] of this.entries) {
      out[key] = {
        fails: entry.fails,
        blocked: this.isBlocked(key),
        blockedUntil: entry.blockedUntil || 0,
        remainingMs: this.remainingBlockMs(key),
        totalFailures: entry.totalFailures || 0,
        lastError: entry.lastError || '',
        lastFailureAt: entry.lastFailureAt || 0,
        lastSuccessAt: entry.lastSuccessAt || 0,
      };
    }
    return out;
  }

  reset() {
    this.entries.clear();
  }
}

module.exports = { ProviderHealth, HEALTH_DEFAULTS };
