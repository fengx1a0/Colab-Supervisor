export function touch(session, now = Date.now()) {
  session.lastActivityAt = now;
  session.idleWarning = false;
}

export async function keepAlive(session, {
  settings, refresh, kernel, isActive, stop, emit, now = Date.now()
}) {
  if (session.tokenExpiresAt - now < 900_000 || !session.tokenExpiresAt) await refresh(session);
  const client = kernel(session);
  const kernels = await client.listKernels();
  session.kernelState = (kernels.find(k => k.name === 'python3') ?? kernels[0])?.execution_state ?? 'stopped';
  if (kernels.some(k => k.execution_state !== 'idle') || isActive(session.id)) {
    touch(session, now);
    return 'busy';
  }
  const minutes = (now - session.lastActivityAt) / 60_000;
  if (settings.idleAutoStopMinutes > 0 && minutes >= settings.idleAutoStopMinutes) {
    const verification = await stop(session.id);
    if (verification.verifiedClean) emit('auto_stopped_idle', {sessionId:session.id, verification});
    return verification.verifiedClean ? 'stopped' : 'unverified';
  }
  if (!session.idleWarning && settings.idleWarnMinutes > 0 && minutes >= settings.idleWarnMinutes) {
    session.idleWarning = true;
    emit('idle_warning', {sessionId:session.id, minutes});
  }
  if (!session.keepAlive || (settings.keepAliveHours > 0 && minutes >= settings.keepAliveHours * 60)) {
    return 'idle';
  }
  try {
    session.hardware = { ...session.hardware, ...(await client.probeHardware()) };
  } catch {
    await client.execute('_colab_supervisor_ka = 1', {silent:true, store_history:false, timeoutMs:10000});
  }
  session.kernelState = 'idle';
  return 'pulse';
}

export function watchdogStatus(sessions, assignments, jobs) {
  return {
    idleWarnings: sessions.filter(s => s.idleWarning).map(s => s.id),
    orphans: assignments.filter(a => !sessions.some(s =>
      s.endpoint === a.endpoint && s.accountId === a.accountId)),
    leftRunning: sessions.filter(s => {
      const job = jobs.findLast(j => j.sessionId === s.id);
      return job && ['completed','failed','cancelled'].includes(job.status);
    }).map(s => s.id)
  };
}
