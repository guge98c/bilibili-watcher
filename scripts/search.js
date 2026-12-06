import axios from 'axios';
import { getWbiKeys, signParams } from './wbi.js';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

// ==================== 硬编码配置（直接改这里）====================
const MIDS = [
  '3691012801169602',
  '316183842',
  '13416784',
  '3546884870244925',
  '3546830396721763',
  '28554995',
  '474921808',
  '28357052',
  '14848367',
  '67079745',
  '14739873',
  '1387592680',
  '14842663',
  '37663924',
  '520155988',
  '119801456',
  '598464467',
  '615957867',
  '356634017',
  '1815948385',
  '473168952',
  '291403256',
  '486233584',
  '479868140',
].map(s => s.trim()).filter(Boolean);

const N8N_URL = 'https://ai.oobb.qzz.io/webhook/bilibili-watcher';
const N8N_BASE = 'https://ai.oobb.qzz.io';
const N8N_CRED_ID = 'dhJAaFXtlwBcu1YJ';
const N8N_API_KEY = (process.env.N8N_API_KEY || '').trim();

const COOKIE = (process.env.BILI_COOKIE || '').trim();
// ==== 分批：每天只跑其中一批，3 天覆盖全部 ====
const TOTAL_BATCHES = 3;
const BATCH_SIZE = Math.ceil(MIDS.length / TOTAL_BATCHES);
const _now = new Date();
const _doy = Math.floor((Date.UTC(_now.getUTCFullYear(), _now.getUTCMonth(), _now.getUTCDate()) - Date.UTC(_now.getUTCFullYear(), 0, 0)) / 86400000);
const FORCED = (process.env.BILI_BATCH || '').trim();
let batchIndex = _doy % TOTAL_BATCHES;
if (FORCED === 'all') batchIndex = -1;
else if (/^[0-2]$/.test(FORCED)) batchIndex = Number(FORCED);
const RUN_MIDS = batchIndex === -1 ? MIDS : MIDS.slice(batchIndex * BATCH_SIZE, (batchIndex + 1) * BATCH_SIZE);
console.log(`批次: ${batchIndex === -1 ? '全部' : (batchIndex + 1) + '/' + TOTAL_BATCHES}，本次 ${RUN_MIDS.length} 个 UP 主`);
// =================================================================

// ---------- 路径 ----------
const STATE_DIR = path.join(process.cwd(), 'state');
const STATE_FILE = path.join(STATE_DIR, 'state.json');

// ---------- Cookie 校验 ----------
function validateCookie(cookie) {
  const required = ['buvid3', 'buvid4', 'SESSDATA', 'bili_jct', 'DedeUserID'];
  const missing = required.filter(k => !cookie.includes(`${k}=`));
  if (missing.length > 0) {
    console.error('===== Cookie 缺少关键字段 =====');
    console.error('缺少:', missing.join(', '));
    process.exit(1);
  }
}

// ---------- 登录自检：cookie 失效就红叉，不要静默空跑 ----------
async function assertLogin() {
  try {
    const res = await axios.get('https://api.bilibili.com/x/web-interface/nav', {
      headers: {
        'Cookie': COOKIE,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://www.bilibili.com/',
      },
      timeout: 20000,
    });
    const d = (res.data && res.data.data) || {};
    if (d.isLogin !== true) {
      console.error('===== Cookie 未登录 =====');
      console.error('B站返回 isLogin=false，字幕接口会一律返回空。请在仓库 secret 里更新 BILI_COOKIE。');
      process.exit(1);
    }
    console.log(`登录自检通过: ${d.uname} (mid=${d.mid})`);
  } catch (e) {
    console.error('登录自检请求失败:', e.message);
    process.exit(1);
  }
}

// ---------- 把同一个 cookie 同步给 n8n ----------
async function syncCookieToN8n() {
  if (!N8N_API_KEY) {
    console.log('未配置 N8N_API_KEY，跳过 n8n 凭据同步');
    return;
  }
  try {
    await axios.patch(`${N8N_BASE}/api/v1/credentials/${N8N_CRED_ID}`, {
      type: 'httpHeaderAuth',
      name: 'B站字幕Cookie',
      data: { name: 'Cookie', value: COOKIE },
    }, {
      headers: { 'X-N8N-API-KEY': N8N_API_KEY, 'Content-Type': 'application/json' },
      timeout: 20000,
    });
    console.log('n8n 凭据已同步为当前 cookie');
  } catch (e) {
    console.log('n8n 凭据同步失败（不影响抓取）:', e.message);
  }
}

// ---------- 状态读写 ----------
function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
function saveState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
  console.log(`状态已写入 state/state.json (${Object.keys(state).length} 个 UP 主)`);
}

// ---------- 请求头 ----------
function buildHeaders(mid) {
  return {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Referer': `https://space.bilibili.com/${mid}/`,
    'Origin': 'https://space.bilibili.com',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Cookie': COOKIE,
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const randomDelay = () => 20000 + Math.floor(Math.random() * 20000);

// ---------- 单次带重试的请求 ----------
async function fetchVideos(mid, imgKey, subKey, maxRetry = 2) {
  for (let attempt = 1; attempt <= maxRetry; attempt++) {
    try {
      const params = signParams(
        { mid, ps: 25, pn: 1, order: 'pubdate' },
        imgKey,
        subKey
      );
      const query = Object.keys(params)
        .sort()
        .map(k => `${k}=${encodeURIComponent(params[k])}`)
        .join('&');
      const url = `https://api.bilibili.com/x/space/wbi/arc/search?${query}`;
      const { data } = await axios.get(url, { headers: buildHeaders(mid), timeout: 15000 });
      if (data.code === 0) {
        return data.data?.list?.vlist || [];
      }
      if ([-352, -412, -799].includes(data.code)) {
        console.error(`  UID ${mid} 风控/限流 (${data.code})，第 ${attempt}/${maxRetry} 次尝试`);
        if (attempt < maxRetry) {
          const wait = randomDelay() + 10000;
          console.log(`  等待 ${(wait / 1000).toFixed(0)} 秒后重试...`);
          await sleep(wait);
          continue;
        }
        return null;
      }
      console.error(`  UID ${mid} API错误: ${data.code} ${data.message}`);
      return [];
    } catch (err) {
      console.error(`  UID ${mid} 网络异常: ${err.message}`);
      if (attempt < maxRetry) {
        await sleep(randomDelay());
        continue;
      }
      return null;
    }
  }
  return null;
}

// ---------- 增量过滤 ----------
// 列表按发布时间倒序（最新的在前），逐条与水位置对比：
//   - created > watermark.created       → 新视频，收下
//   - created === watermark.created && bvid !== watermark.bvid → 同一秒不同视频，收下
//   - 其他                              → 停止扫描（后面全是旧视频）
function filterNewVideos(vlist, stateEntry) {
  const newVideos = [];
  for (const v of vlist) {
    const created = Number(v.created) || 0;
    if (!stateEntry) {
      // 首次运行，无水位线 → 全部收录
      newVideos.push(v);
      continue;
    }
    const stateCreated = Number(stateEntry.created) || 0;
    if (created > stateCreated) {
      // 时间比水位线新 → 新视频
      newVideos.push(v);
    } else if (created === stateCreated && v.bvid !== stateEntry.bvid) {
      // 时间相同但 bvid 不同 → 新视频（同一秒发的另一条）
      newVideos.push(v);
    } else {
      // 时间等于或早于水位线 → 停止
      break;
    }
  }
  return newVideos;
}

// ---------- 提交状态到 Git ----------
// 4 个前提条件：
//   1. workflow 有 permissions: contents: write（否则 git push 403）
//   2. Actions runner 上需要 git 身份配置
//   3. "nothing to commit" 不会抛异常（用 || 短路）
//   4. git push origin HEAD 推当前分支，不写死 main
function commitState() {
  try {
    execSync('git add state/', { stdio: 'pipe' });
    // 没有变化时 diff 返回 0，|| 短路跳过 commit，整体退出码为 0
    execSync('git diff --cached --quiet || git commit -m "chore: update state" --no-verify', { stdio: 'pipe' });
    // checkout@v4 + persist-credentials: true 已配好 remote，直接 push 即可
    execSync('git push origin HEAD', { stdio: 'pipe' });
    console.log('状态已提交回仓库');
  } catch (e) {
    // 提交失败不致命：下次运行会重发同样的视频，n8n 的 processedBvids 会去重
    console.error('状态提交失败（不影响本次数据）:', e.message.slice(0, 200));
  }
}


// ========== 主流程 ==========
const allVideos = [];
const failedMids = [];

try {
  validateCookie(COOKIE);
  await assertLogin();
  await syncCookieToN8n();
  console.log(`共 ${RUN_MIDS.length} 个 UP 主`);
  await sleep(2000 + Math.random() * 2000);

  const { imgKey, subKey } = await getWbiKeys(axios, buildHeaders(RUN_MIDS[0]));
  console.log('wbi keys 获取成功');

  const state = loadState();

  // 第一轮：主循环
  // 单次处理一个 UP 主：成功返回 true，未取到返回 false
  const handleMid = async (mid, state, imgKey, subKey, tag) => {
    console.log(`\n${tag} 处理 UID: ${mid}`);
    const vlist = await fetchVideos(mid, imgKey, subKey);
    if (vlist === null) {
      console.log(`  UID ${mid} 未取到，稍后重试`);
      return false;
    }
    if (vlist.length === 0) return true;

    const author = vlist[0].author;
    console.log(`  获取到 ${vlist.length} 个视频，UP主: ${author}`);
    console.log(`  最新: ${vlist[0].bvid} - ${vlist[0].title}`);

    const stateEntry = state[mid] || null;
    if (!stateEntry) console.log('  首次收录，仅记录水位线，不推送历史视频');
    const newVideos = stateEntry ? filterNewVideos(vlist, stateEntry) : [];

    if (newVideos.length > 0) {
      console.log(`  其中 ${newVideos.length} 条是新视频`);
      for (const v of newVideos) {
        allVideos.push({ bvid: v.bvid, title: v.title, created: v.created, mid, author });
      }
    } else {
      console.log(`  无新视频`);
    }

    state[mid] = {
      bvid: vlist[0].bvid,
      title: vlist[0].title,
      created: vlist[0].created,
      author: author,
      updatedAt: new Date().toISOString(),
    };
    return true;
  };

  // 第一轮：正常抓取
  for (let i = 0; i < RUN_MIDS.length; i++) {
    const ok = await handleMid(RUN_MIDS[i], state, imgKey, subKey, `[${i + 1}/${RUN_MIDS.length}]`);
    if (!ok) failedMids.push(RUN_MIDS[i]);

    if (i < RUN_MIDS.length - 1) {
      const wait = randomDelay();
      console.log(`  等待 ${(wait / 1000).toFixed(0)} 秒切换下一个UP主...`);
      await sleep(wait);
    }
  }

  // 第二轮：只补失败的，每个最多再试一次，每次间隔 30 秒
  if (failedMids.length > 0) {
    const retryList = failedMids.slice();
    failedMids.length = 0;
    console.log(`\n===== 重试阶段：${retryList.length} 个 UID =====`);
    for (let j = 0; j < retryList.length; j++) {
      console.log('  等待 30 秒后重试...');
      await sleep(30000);
      const ok = await handleMid(retryList[j], state, imgKey, subKey, `[重试 ${j + 1}/${retryList.length}]`);
      if (!ok) failedMids.push(retryList[j]);
    }
  }
  // 保存状态
  saveState(state);

  console.log(`\n===== 汇总 =====`);
  console.log(`共 ${allVideos.length} 条新视频，${failedMids.length} 个 UID 失败`);

  // ★ 先发消息，再提交状态（顺序关键！）
  // 先发 n8n → 后 commit：如果 commit 失败，水位线没推进，下次运行重发同样的视频
  //   → n8n 的 processedBvids 拦住，不丢数据 ✅
  // 先 commit → 后发 n8n：如果 n8n 挂了，水位线已推进，这批视频永远不会再发 → 数据丢失 ❌
  if (allVideos.length > 0) {
    await axios.post(N8N_URL, { videos: allVideos }, { timeout: 30000 });
    console.log(`已发送 ${allVideos.length} 条视频到 n8n`);
  } else {
    console.log('无新视频，跳过 n8n 发送');
  }

  // 提交状态到仓库（Git 记忆闭环）
  // 状态统一由 workflow 的 Commit state 步骤提交，脚本内不再 commit

} catch (err) {
  console.error('===== 执行失败 =====');
  console.error('错误信息:', err.message);
  process.exit(1);
}
