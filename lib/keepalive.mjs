export function touch(session, now = Date.now()) {
  session.lastActivityAt = now;
  session.idleWarning = false;
}

export function isSessionPinned(session, now = Date.now()) {
  if (!session?.pinKeepAlive) return false;
  const until = Number(session.pinUntil);
  if (Number.isFinite(until) && until > 0 && now >= until) return false;
  return true;
}

export function applySessionPin(session, opts = {}, now = Date.now()) {
  const hasHold = opts.holdMinutes !== undefined && opts.holdMinutes !== null;
  if (hasHold && (!Number.isFinite(Number(opts.holdMinutes)) || Number(opts.holdMinutes) < 0)) {
    throw new Error('holdMinutes must be a non-negative number');
  }
  const holdMin = hasHold ? Number(opts.holdMinutes) : null;
  const hasPin = opts.pinKeepAlive !== undefined || hasHold;
  if (hasPin) {
    const nextPin = opts.pinKeepAlive !== undefined ? Boolean(opts.pinKeepAlive) : holdMin > 0;
    const wasPinned = Boolean(session.pinKeepAlive);
    session.pinKeepAlive = nextPin;
    if (nextPin) {
      session.keepAlive = true;
      session.idleWarning = false;
      session.pinUntil = holdMin != null && holdMin > 0 ? now + Math.round(holdMin * 60_000) : null;
    } else {
      session.pinUntil = null;
      if (wasPinned) touch(session, now);
      if (opts.enabled !== undefined || opts.keepAlive !== undefined) {
        session.keepAlive = Boolean(opts.enabled ?? opts.keepAlive);
      }
    }
    return session;
  }
  if (opts.enabled !== undefined || opts.keepAlive !== undefined) {
    session.keepAlive = Boolean(opts.enabled ?? opts.keepAlive);
    if (!session.keepAlive && session.pinKeepAlive) {
      session.pinKeepAlive = false;
      session.pinUntil = null;
    }
    return session;
  }
  session.keepAlive = !session.keepAlive;
  return session;
}

export async function keepAlive(session, {
  settings, refresh, kernel, runtimes, isActive, stop, emit, now = Date.now()
}) {
  if (session.pinKeepAlive && Number(session.pinUntil) > 0 && now >= Number(session.pinUntil)) {
    session.pinKeepAlive = false;
    session.pinUntil = null;
  }
  const pinned = isSessionPinned(session, now);
  const lastActive = session.lastActivityAt || session.createdAt || now;
  const minutes = (now - lastActive) / 60_000;
  const idleStopDue = !pinned && !isActive(session.id) &&
    settings.idleAutoStopMinutes > 0 &&
    minutes >= settings.idleAutoStopMinutes;

  let client;
  let kernels;
  try {
    let refreshed = false;
    const missingRuntime = Boolean(runtimes && typeof runtimes.has === 'function' && !runtimes.has(session.id));
    if (!session.tokenExpiresAt || session.tokenExpiresAt - now < 900_000 || missingRuntime) {
      await refresh(session);
      refreshed = true;
    }
    client = kernel(session);
    try {
      kernels = await client.listKernels();
    } catch (innerErr) {
      if (!refreshed && (innerErr?.status === 401 || innerErr?.status === 403)) {
        await refresh(session);
        refreshed = true;
        client = kernel(session);
        kernels = await client.listKernels();
      } else {
        throw innerErr;
      }
    }
  } catch (err) {
    const runtimeGone = err?.status === 404 || err?.status === 410 ||
      /Runtime is no longer assigned/i.test(err?.message || '');
    if (idleStopDue && runtimeGone) {
      const verification = await stop(session.id);
      if (verification?.verifiedClean) emit('auto_stopped_idle', { sessionId: session.id, verification });
      return verification?.verifiedClean ? 'stopped' : 'unverified';
    }
    throw err;
  }

  session.kernelState = (kernels.find(k => k.name === 'python3') ?? kernels[0])?.execution_state ?? 'stopped';
  if (kernels.some(k => k.execution_state !== 'idle') || isActive(session.id)) {
    touch(session, now);
    return 'busy';
  }
  if (pinned) {
    session.idleWarning = false;
  } else {
    if (settings.idleAutoStopMinutes > 0 && minutes >= settings.idleAutoStopMinutes) {
      const verification = await stop(session.id);
      if (verification?.verifiedClean) emit('auto_stopped_idle', { sessionId: session.id, verification });
      return verification?.verifiedClean ? 'stopped' : 'unverified';
    }
    if (!session.idleWarning && settings.idleWarnMinutes > 0 && minutes >= settings.idleWarnMinutes) {
      session.idleWarning = true;
      emit('idle_warning', { sessionId: session.id, minutes });
    }
    if (!session.keepAlive || (settings.keepAliveHours > 0 && minutes >= settings.keepAliveHours * 60)) {
      return 'idle';
    }
  }
  try {
    session.hardware = { ...session.hardware, ...(await client.probeHardware()) };
  } catch {
    await client.execute('_colab_supervisor_ka = 1', { silent: true, store_history: false, timeoutMs: 10000 });
  }
  session.kernelState = 'idle';
  return 'pulse';
}

export function watchdogStatus(sessions, assignments, jobs) {
  return {
    idleWarnings: sessions.filter(s => s.idleWarning && !isSessionPinned(s)).map(s => s.id),
    orphans: assignments.filter(a => !sessions.some(s =>
      s.endpoint === a.endpoint && s.accountId === a.accountId)),
    leftRunning: sessions.filter(s => {
      if (isSessionPinned(s)) return false;
      const job = jobs.findLast(j => j.sessionId === s.id);
      return job && ['completed','failed','cancelled'].includes(job.status);
    }).map(s => s.id)
  };
}
