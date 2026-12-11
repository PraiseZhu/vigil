import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { ORDER_TYPES } from './bin/outbox.mjs';

const prompt = fs.readFileSync(new URL('./companion/PROMPT.md', import.meta.url), 'utf8');
const sections = new Map([...prompt.matchAll(/^## (.+)\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)]
  .map(([, title, body]) => [title, body]));
const restrictions = [
  '不自己改代码', '不推送', '不合并', '不把 PR 转正式或转回草稿',
  '不 Approve', '不删除任何定时任务', '不动老盯梢的定时任务和状态目录',
  '不在回执里写没有核实过的结果',
];

test('SC5: every wire order has a section, a Cindy tool and an ack example', () => {
  assert.equal(ORDER_TYPES.length, 9);
  for (const type of ORDER_TYPES) {
    const body = sections.get(type);
    assert.ok(body, `missing section: ${type}`);
    assert.match(body, /list_machines|send_to_session|send_message_to_user|archive_sessions/);
    assert.match(body, /node watchers\/steward\/bin\/steward-ack\.mjs --order <ID> --result \w+/);
  }
});

test('SC5: all eight restrictions are separate bullets', () => {
  const body = sections.get('禁止项');
  for (const text of restrictions) assert.ok(body.includes(`- ${text}。\n`), text);
});

test('companion instructions cover lookup, delivery, handoff and owner query', () => {
  assert.match(sections.get('找原会话'), /1\. 查总管登记[\s\S]*2\. .*schedule_list[\s\S]*3\. .*批准执行派发[\s\S]*4\. .*标题[\s\S]*有多个候选或一个都没有/);
  assert.match(sections.get('启动消息'), /GitHub 插件.*\/pr.*<PR 链接>.*合并或关闭/);
  assert.match(sections.get('新建专属会话'), /常驻机[\s\S]*project_path[\s\S]*托管工作树[\s\S]*#<PR号>-<任务名>丨<MMDD>[\s\S]*任务 issue[\s\S]*问题清单[\s\S]*作者交接文档路径[\s\S]*定时任务是活动的/);
  assert.match(sections.get('takeover'), /list_machines[\s\S]*仍离线[\s\S]*已上线回 `online`/);
  assert.match(sections.get('pause_original'), /只在原电脑用 `schedule_pause` 暂停这一条，不删除[\s\S]*send_to_session/);
  assert.match(sections.get('notify_human'), /`cindy_feishu_bot` 的 `send_message_to_user`[\s\S]*飞书[\s\S]*发一条通知/);
  assert.match(sections.get('归属查询'), /steward-owner\.mjs --pr/);
});

test('SC9: Feishu notices name the companion own Feishu tool, never send_text', () => {
  assert.equal(prompt.includes('send_text'), false);
  assert.equal([...prompt.matchAll(/`cindy_feishu_bot` 的 `send_message_to_user`/g)].length, 2);
});

test('507 SC6: no retired instructions and a fail-closed follow model', () => {
  for (const type of ['checkpoint', 'swap']) assert.equal(sections.has(type), false);
  assert.match(prompt.split('## 找原会话')[0], /halted: true.*只执行 `stop_and_notify`.*archive_follower/);
  const body = sections.get('新建专属会话');
  assert.match(body, /pr_follow_settings[\s\S]*settings\.follow_model[\s\S]*model_agent_kind[\s\S]*model[\s\S]*effort[\s\S]*provider_id[\s\S]*agent_device_id[\s\S]*fast_mode[\s\S]*原样传给/);
  assert.match(body, /没有跟进模型、读不到[\s\S]*不建会话[\s\S]*failed[\s\S]*原始错误[\s\S]*不落默认，也不换网关/);
  assert.match(body, /先了解再动手[\s\S]*接管时附已核实的原会话设备和会话 ID[\s\S]*get_session_runtime[\s\S]*模型和推理强度必须一致[\s\S]*created/);
});

test('507 SC6: the startup message reads context then narrows work and verifies', () => {
  const bullets = sections.get('先了解再动手').split('\n').filter((line) => /^\d\. /.test(line));
  assert.equal(bullets.length, 5);
  assert.match(bullets[0], /pr.*接手已有 PR.*PR 正文.*验收标准.*未解决的讨论.*失败检查的日志.*基础分支的改动.*get_chat_history.*结论和已定决策/);
  assert.match(bullets[1], /动手前.*要达成什么.*挡住合并的每一项.*每一项打算怎么验证/);
  assert.match(bullets[2], /依赖升级类.*最小适配.*不顺手升级.*改变业务行为就停手.*自动生成内容类.*生成结果或生成流程.*任务 issue.*PR 正文.*不扩大范围/);
  assert.match(bullets[3], /CI 失败.*P0–P2.*证据.*撤掉修复就失败.*基础分支.*一轮只推一次，不合并/);
  assert.match(bullets[4], /需要用户决定时停手.*卡点、证据和待选项，不硬改/);
});

test('507 SC6: notices include follower evidence and archive checks all five gates', () => {
  assert.match(sections.get('notify_human'), /get_chat_history.*最近一两条.*卡点.*120 字.*未能读取跟进方说明/);
  assert.match(sections.get('stop_and_notify'), /send_to_session.*停止.*schedule_get.*get_chat_history.*最近一两条.*卡点.*120 字.*未能读取跟进方说明/);
  const body = sections.get('archive_follower');
  const gates = body.split('\n').filter((line) => /^\d\. /.test(line));
  assert.equal(gates.length, 5);
  assert.match(gates[0], /PR 确实已合并/);
  assert.match(gates[1], /list_sessions.*存在、没置顶、当前没有在跑的轮次/);
  assert.match(gates[2], /manage_session_prs.*没有挂着其他还开着的 PR/);
  assert.match(gates[3], /schedule_list.*已不在或已停.*还在活动就先不回执，等下一次投递/);
  assert.match(gates[4], /dedicated.*标题以 `#<本 PR 号>` 开头/);
  assert.match(body, /archive_sessions.*deviceId::sessionId.*archived.*已归档或已删除.*gone.*skipped.*写原因.*失败.*failed/);
});

test('523 SC2/SC3/SC4/SC6: prompt covers early-prep takeover gate, first-step pr_card, 1m recheck, offline acks and Cindy-based pause', () => {
  assert.match(sections.get('先了解再动手'), /第一步立即调用 `pr_card` 开启本 PR 的后台跟进定时任务并确认激活/);
  assert.match(sections.get('新建专属会话'), /每隔 1 分钟复查一次/);
  assert.match(sections.get('takeover'), /takeover_due_at[\s\S]*不得提前建专属会话[\s\S]*到点后立刻再用 `list_machines` 复核/);
  assert.match(sections.get('pause_original'), /以 `list_machines` 的 Cindy 在线状态为准[\s\S]*明确离线时直接回 `offline`/);
  assert.match(sections.get('nudge'), /list_machines.*明确离线回 `offline`/);
  assert.match(sections.get('forward_blocker'), /list_machines.*明确离线回 `offline`/);
});
