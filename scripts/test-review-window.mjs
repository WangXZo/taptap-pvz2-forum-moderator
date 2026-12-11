// 时间窗口 + 重复内容判据的回归测试（2026-12-11）
//
// 大哥口径：
//   「处理设置时间窗口，只处理 10 分钟~7 天。（10 分钟内、超过 7 天不处理。这个放配置可能会改）
//     不重复处理、即回复发送中包含相似相同内容（与我们的内容）不再重复处理。」
//   「且优先从新到旧、每 1 小时，重排队列。」
//
// 这里锁三件事：
//   ① 窗口判据（too_new / ok / too_old / unknown，秒与毫秒都认，边界含等于）
//   ② 重复内容判据（包含开头 / 签名 / bigram 相似）
//   ③ review-watch 的接线（用窗口扫、读配置里的重排间隔、不再用 from 游标深翻）
//
// 跑法：node scripts/test-review-window.mjs
import {
  windowState,
  similarity,
  normForCompare,
  findDuplicateReply,
  toSec,
  DEFAULT_WINDOW,
} from './lib/review-window.mjs';
import { readFileSync } from 'node:fs';

let pass = 0;
let fail = 0;
const t = (name, ok, extra = '') => {
  if (ok) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name}${extra ? ' → ' + extra : ''}`);
  }
};

const NOW = Date.parse('2026-12-11T12:00:00Z');
const nowSec = Math.floor(NOW / 1000);
const ago = (sec) => nowSec - sec;

console.log('\n== ① 时间窗口判据 ==');
{
  const W = DEFAULT_WINDOW;
  t('默认窗口是 10 分钟 ~ 7 天', W.minAgeMinutes === 10 && W.maxAgeDays === 7);
  t('5 分钟前 → too_new', windowState(ago(300), NOW, W) === 'too_new');
  t('11 分钟前 → ok', windowState(ago(11 * 60), NOW, W) === 'ok');
  t('3 天前 → ok', windowState(ago(3 * 86400), NOW, W) === 'ok');
  t('8 天前 → too_old', windowState(ago(8 * 86400), NOW, W) === 'too_old');
  t('正好 10 分钟 → ok（含边界）', windowState(ago(600), NOW, W) === 'ok');
  t('正好 7 天 → ok（含边界）', windowState(ago(7 * 86400), NOW, W) === 'ok');
  t('拿不到发布时间 → unknown（不猜）', windowState(0, NOW, W) === 'unknown');

  // 毫秒时间戳也认
  t('毫秒时间戳同样判对', windowState(ago(300) * 1000, NOW, W) === 'too_new');
  t('toSec 兼容秒/毫秒', toSec(1796951959) === 1796951959 && toSec(1796951959000) === 1796951959);

  // 窗口可改（大哥：这个放配置可能会改）
  const W2 = { minAgeMinutes: 0, maxAgeDays: 30 };
  t('改成 0 分钟~30 天后：2 分钟前 → ok', windowState(ago(120), NOW, W2) === 'ok');
  t('改成 30 天后：20 天前 → ok', windowState(ago(20 * 86400), NOW, W2) === 'ok');
  t('改成 30 天后：40 天前 → too_old', windowState(ago(40 * 86400), NOW, W2) === 'too_old');
}

console.log('\n== ② 归一化与相似度 ==');
{
  t('去空白', normForCompare('你 好') === '你好');
  t('去标点', normForCompare('你好，世界！') === '你好世界');
  t('去表情标记', normForCompare('[表情_微笑]你好') === '你好');
  t('相同文本相似度 = 1', Math.abs(similarity('账号丢失了怎么办', '账号丢失了怎么办') - 1) < 1e-9);
  t('无关文本相似度很低', similarity('账号丢失了怎么办', '这个活动什么时候开') < 0.2);
  // 真实场景比的是**我们那条固定模板**（长文本）：改几个字/加个语气词仍然很相似。
  // 短句不合适 —— bigram 分母太小，改两个字就掉到 0.7 以下。
  const LONG_A = '存档丢失请先确认登录账号是否一致，再到设置里绑定手机号后重新登录试试，如果还是不行请联系客服处理。';
  const LONG_B = '存档丢失请先确认登录账号是否一致，再到设置里面绑定手机号后重新登录试试，如果还是不行请联系客服来处理。';
  const s1 = similarity(LONG_A, LONG_B);
  t('长模板改几个字仍高度相似（≥0.8）', s1 >= 0.8, String(s1.toFixed(3)));
  t('无关长文本不会误判', similarity(LONG_A, '这个活动什么时候结束啊我还没打够呢') < 0.2);
}

console.log('\n== ③ 重复内容判据 ==');
{
  const OUR = '存档丢失请先确认登录账号是否一致，再到设置里绑定手机号后重新登录试试。';

  // 完全一致
  const a = findDuplicateReply({ comments: [{ id: 1, text: OUR }], ourText: OUR });
  t('完全一致 → 判重', a.duplicated === true && a.why === 'contains_head', JSON.stringify(a));

  // 改标点/加字
  const b = findDuplicateReply({
    comments: [{ id: 2, text: '存档丢失？请先确认登录账号是否一致！再到设置里绑定手机号后重新登录试试。' }],
    ourText: OUR,
  });
  t('改标点仍判重', b.duplicated === true, JSON.stringify(b));

  // 签名命中（内容不同、但带我们签名）
  const c = findDuplicateReply({
    comments: [{ id: 3, text: '完全不同的话', signatureField: '「版主助手-小鲸鱼」' }],
    ourText: OUR,
    signature: '「版主助手-小鲸鱼」',
  });
  t('无关内容 + 无签名 → 不判重', c.duplicated === false, JSON.stringify(c));
  const c2 = findDuplicateReply({
    comments: [{ id: 3, text: '「版主助手-小鲸鱼」随便说说' }],
    ourText: OUR,
    signature: '「版主助手-小鲸鱼」',
  });
  t('带我们签名 → 判重', c2.duplicated === true && c2.why === 'our_signature', JSON.stringify(c2));

  // 富文本形状
  const d = findDuplicateReply({
    comments: [{ id: 4, contents: { json: [{ text: OUR }] } }],
    ourText: OUR,
  });
  t('contents.json 富文本也能读', d.duplicated === true, JSON.stringify(d));

  // 空列表 / 空文本
  t('没有回复 → 不判重', findDuplicateReply({ comments: [], ourText: OUR }).duplicated === false);
  t('我们正文为空 → 不判重（不误伤）', findDuplicateReply({ comments: [{ id: 5, text: 'abc' }], ourText: '' }).duplicated === false);
  t('回复里没有正文 → 跳过该条', findDuplicateReply({ comments: [{ id: 6 }], ourText: OUR }).duplicated === false);
}

console.log('\n== ④ review-watch 接线（静态锁）==');
{
  const src = readFileSync(new URL('./review-watch.mjs', import.meta.url), 'utf8');
  const code = src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  t('用 windowState 判窗口', code.includes('windowState('));
  t('用 findDuplicateReply 判重复', code.includes('findDuplicateReply('));
  t('读配置的窗口', /AC\.window\?\.minAgeMinutes/.test(code) && /AC\.window\?\.maxAgeDays/.test(code));
  t('读配置的重排间隔', /AC\.requeueEverySeconds/.test(code));
  t('🔴 不再用 from 游标深翻（无 review-cursor 导入）', !code.includes('review-cursor'));
  t('🔴 每轮不再依赖 nextCursorPage', !code.includes('nextCursorPage'));
  t('整页超窗就停（按时间停翻）', /outOfWindow === list\.length/.test(code));
  t('队列按新→旧排序', /st\.queue\.sort\(\(a, b\) => Number\(b\.publishTime/.test(code));
  // 配置项真的在 config.json 里
  const cfg = JSON.parse(readFileSync(new URL('./config.json', import.meta.url), 'utf8'));
  const al = cfg.review?.accountLost || {};
  t('config 有 window.minAgeMinutes', Number(al.window?.minAgeMinutes) === 10, JSON.stringify(al.window));
  t('config 有 window.maxAgeDays', Number(al.window?.maxAgeDays) === 7);
  t('config 有 requeueEverySeconds=3600', Number(al.requeueEverySeconds) === 3600);
  t('config 有 maxPagesPerScan', Number(al.maxPagesPerScan) > 0);
  t('config 有 dedupeProbePerRound', Number(al.dedupeProbePerRound) >= 0);
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;