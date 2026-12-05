const pct = (value) => Number.isFinite(value) ? `${(value * 100).toFixed(2)}%` : '未知';
const minutes = (value) => Number.isFinite(value) ? `${value.toFixed(2)} 分钟` : '未知';

function row(name, legacy, current, format, { allowEqual = false } = {}) {
  let verdict = '待补证';
  if (Number.isFinite(legacy) && Number.isFinite(current)) {
    verdict = current < legacy || (allowEqual && current === legacy) ? '达标' : '未达标';
  }
  return `| ${name} | ${format(legacy)} | ${format(current)} | ${verdict} |`;
}

function displayName(name) {
  return name.replace(/[\s]+/g, ' ').trim().replace(/[&<>]/g, (character) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[character]
  )).replace(/[\\|`*_\[\]~]/g, '\\$&');
}

function windowText({ since, until }) {
  return `${since} 至 ${until ?? '未设截止'}`;
}

export function compareLegacy(legacy, current, { since, until, legacyLabel, currentLabel }) {
  const oldLabel = displayName(legacyLabel);
  const newLabel = displayName(currentLabel);
  const oldDuration = legacy.pushedDurationMinutes;
  const oldCi = Number.isSafeInteger(legacy.unknownRed)
    ? ` ${legacy.pushed - legacy.unknownRed} 个有证据，${legacy.unknownRed} 个未知`
    : '未补证';
  return [
    '# 修复推送度量对比',
    '',
    `- ${oldLabel}（${windowText(legacy.window)}）共 ${legacy.pushed} 次修复推送。耗时样本 ${oldDuration.samples} 个，未知 ${legacy.pushed - oldDuration.samples} 个。改红率${oldCi}。`,
    `- ${newLabel}（${windowText({ since, until })}）共 ${current.pushes} 次修复推送。耗时样本 ${current.M1.samples} 个，未知 ${current.M1.unknown} 个。改红率 ${current.pushes - current.M3Unknown} 个有证据，${current.M3Unknown} 个未知。`,
    `- ${newLabel}单列基础分支同步推送 ${current.excluded.baseSync} 次，停手中推送 ${current.excluded.halted} 次。同一次推送可以同时命中两类。`,
    ...(legacy.githubReadFailures !== undefined
      ? [`- 旧版补证读取失败 ${legacy.githubReadFailures} 个提交。读取达到上限：${legacy.githubReadLimitReached ? '是' : '否'}。`]
      : []),
    '',
    `| 指标 | ${oldLabel} | ${newLabel} | 达标判断 |`,
    '|---|---:|---:|---|',
    row('修复耗时中位数', oldDuration.p50, current.M1.p50, minutes),
    row('推送后又来一轮的比例', legacy.pushedWithLaterPushRatio, current.M2, pct),
    row('改红率', legacy.redRate, current.M3, pct, { allowEqual: true }),
    '',
    '耗时只算推了代码的修复。旧版从派出到记录结果，起点晚于新版的「进入要修」。新版从进入「要修」到观察到推送。',
    '',
    '又来一轮指同一个 PR 在各自统计时段内还有修复推送。改红指同名、同来源的必需检查由通过变成非基建故障的失败。改红率的分母仅含有判定证据的修复推送。',
  ].join('\n');
}
