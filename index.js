// Old-School-Auto-Summary v2.2.1（原「总结助手」；v1.x 为二级总结功能，v2.0.x 加入聊天窗口，v2.1.x 精简勾选界面 + 启用开关 + 二级总结/聊天窗口可单独选 API，v2.2.x 预设保存全部设置、预设栏移到最前、一级总结可折叠）
// 达到阈值提醒 → 生成总结（优先酒馆助手 generateRaw）→ 可编辑弹窗 → 确认后写入世界书（复制模板条目）→ 隐藏已总结楼层

const MODULE = 'summary_helper';
const SKIP_FLOORS = 10; // “跳过本轮”后，再过多少层才重新提醒

const DEFAULT_PROMPT =
    '请把以下对话整理成剧情总结：用第三人称、过去时，按时间顺序记录关键事件、人物关系与情绪变化、已确定的设定与约定、尚未解决的线索。保持客观简洁，人名与称呼与原文一致。';

const DEFAULT_CHAT_PROMPT =
    '你是协助整理 SillyTavern 世界书的助手。用户会提供若干世界书的条目（带书名与 uid）和自己整理好的资料，请与用户讨论如何拆分、归类、改写，并按用户的要求给出内容。';

const DEFAULT_CHAT_PROPOSAL_PROMPT =
    '需要新建或修改世界书条目时，在回复里附一个 ```json 代码块，内容是数组，每个元素包含：book（书名，取自上面出现过的某本）、action（update 或 create）、uid（update 时填该书里已有条目的 uid 数字）、title、type（blue 常驻 或 green 关键词触发）、keys（触发词字符串数组，绿灯必填）、content（条目全文）。用户只是讨论时用普通文字回复；用户要条目时再附代码块。';

const DEFAULT_CHAT_SUM_PROMPT =
    '把下面的聊天整理成一份摘要，供之后接着聊时衔接使用：记录用户的目标与已达成的决定、已拆分或改写的世界书条目（含书名、uid、标题和要点）、尚未解决的问题与待办。用第三人称、简洁客观；若给出了此前的摘要，把它的有效内容合并进来。';

const DEFAULTS = Object.freeze({
    enabled: true,
    tokenThreshold: 12000,
    keepLast: 4,
    summaryPrompt: DEFAULT_PROMPT,
    worldbookName: '', // 目标世界书
    templateUid: null, // 模板条目的 uid（空则用内置默认）
    nextOrder: 100, // 下一条总结条目的顺序值，每写入一条自动 +1
    apiMode: 'current', // 'current' 当前连接 | 'custom' 额外 API
    apiUrl: '',
    apiKey: '',
    apiSource: 'openai',
    apiModel: '',
    apiProfileId: '', // 额外 API 下选的“连接配置”id；空则用下面手动填的
    apiProfileModel: '', // 选了连接配置时覆盖其模型；空则用配置自带的
    apiMaxTokens: 4096, // 额外 API（连接配置或手动）的最大输出 token
    chatSystemPrompt: DEFAULT_CHAT_PROMPT, // 聊天窗口的系统提示词
    chatProposalPrompt: DEFAULT_CHAT_PROPOSAL_PROMPT, // 告诉模型怎样给出世界书修改提议
    chatMaxTokens: 60000, // 聊天上下文上限（token），0 = 不限制
    chatAutoCompress: true, // 超过上限时自动压缩较早的聊天
    chatKeepLast: 4, // 压缩时至少保留最近几条消息
    chatSumPrompt: DEFAULT_CHAT_SUM_PROMPT, // 摘要提示词
});

const API_SOURCES = ['openai', 'claude', 'openrouter', 'makersuite', 'vertexai', 'azure_openai', 'custom', 'deepseek', 'xai'];

// 通用 API 选择（二级总结预设、聊天窗口共用）：follow 跟随一级总结 | current 当前连接 | profile 连接配置 | manual 手动填写
const API_CFG_DEFAULTS = Object.freeze({ mode: 'follow', profileId: '', profileModel: '', url: '', key: '', source: 'openai', model: '', maxTokens: 4096 });
const API_MODES = ['follow', 'current', 'profile', 'manual'];

let flowActive = false;

/* ---------------- 设置 ---------------- */

function getSettings() {
    const { extensionSettings } = SillyTavern.getContext();
    if (!extensionSettings[MODULE]) {
        extensionSettings[MODULE] = structuredClone(DEFAULTS);
    }
    for (const key of Object.keys(DEFAULTS)) {
        if (!Object.hasOwn(extensionSettings[MODULE], key)) {
            extensionSettings[MODULE][key] = DEFAULTS[key];
        }
    }
    return extensionSettings[MODULE];
}

/* ---- 预设保存全部设置（v2.2.0）：当前设置是“工作副本”，每次保存都同步记进正在用的预设；切换预设时把预设里的设置套回来 ---- */

const PRESET_L1_KEYS = ['tokenThreshold', 'keepLast', 'summaryPrompt', 'worldbookName', 'templateUid', 'nextOrder', 'apiMode', 'apiUrl', 'apiKey', 'apiSource', 'apiModel', 'apiProfileId', 'apiProfileModel', 'apiMaxTokens'];
const PRESET_CHAT_KEYS = ['chatSystemPrompt', 'chatProposalPrompt', 'chatMaxTokens', 'chatAutoCompress', 'chatKeepLast', 'chatSumPrompt', 'chatApi', 'chatSum'];
let syncMainPanelFn = null; // 把一级、聊天的设置重新填回界面（buildPanel 里赋值）

function pickSettings(s, keys) {
    const o = {};
    for (const k of keys) if (s[k] !== undefined) o[k] = structuredClone(s[k]);
    return o;
}

// 把当前设置记进正在用的预设
function mirrorActivePreset() {
    const s = getSettings();
    const l2 = s.l2;
    if (!l2 || !Array.isArray(l2.presets)) return;
    const p = l2.presets.find((x) => x.id === l2.activeId);
    if (!p) return;
    p.l1 = pickSettings(s, PRESET_L1_KEYS);
    p.chat = pickSettings(s, PRESET_CHAT_KEYS);
}

// 把预设里的设置套回当前设置；老预设没有记过就保持当前设置不动（下次保存时记下来）
function applyPresetSettings(p) {
    const s = getSettings();
    if (p.l1 && typeof p.l1 === 'object') {
        for (const k of PRESET_L1_KEYS) if (Object.hasOwn(p.l1, k)) s[k] = structuredClone(p.l1[k]);
    }
    if (p.chat && typeof p.chat === 'object') {
        for (const k of PRESET_CHAT_KEYS) {
            if (!Object.hasOwn(p.chat, k)) continue;
            if (k === 'chatSum') {
                const target = getChatSum(); // 就地改，界面里拿着的是同一个对象
                for (const key of Object.keys(target)) delete target[key];
                Object.assign(target, structuredClone(p.chat[k]));
            } else {
                s[k] = structuredClone(p.chat[k]);
            }
        }
    }
}

// 切换正在用的预设：先把当前设置记进旧预设，再套上新预设的设置
function switchPreset(id) {
    const l2 = getL2();
    if (l2.activeId === id) return;
    mirrorActivePreset();
    l2.activeId = id;
    const p = getActivePreset();
    if (p) applyPresetSettings(p);
    saveSettings();
    try {
        syncMainPanelFn?.();
    } catch (err) {
        console.warn('[总结助手] 刷新设置界面失败', err);
    }
}

function saveSettings() {
    try {
        mirrorActivePreset();
    } catch (err) {
        console.warn('[总结助手] 同步预设失败', err);
    }
    SillyTavern.getContext().saveSettingsDebounced();
}

/* ---------------- 聊天内状态（存在 chatMetadata） ---------------- */

function getMeta() {
    const { chatMetadata } = SillyTavern.getContext();
    if (!chatMetadata[MODULE]) {
        chatMetadata[MODULE] = { summarizedUpTo: 0, draft: null, summaries: [], skipUntil: 0 };
    }
    return chatMetadata[MODULE];
}

async function saveMeta() {
    const ctx = SillyTavern.getContext();
    const fn = ctx.saveMetadata || ctx.saveMetadataDebounced;
    if (fn) await fn();
}

/* ---------------- 统计与范围 ---------------- */

// 统计“已总结位置之后、未被隐藏”的楼层数与 token 数
async function countPending(meta) {
    const ctx = SillyTavern.getContext();
    const chat = ctx.chat || [];
    const texts = [];
    for (let i = Math.min(meta.summarizedUpTo, chat.length); i < chat.length; i++) {
        const m = chat[i];
        if (m.is_system) continue; // 被 /hide 隐藏的楼层
        texts.push(m.mes || '');
    }
    const tokens = texts.length ? await ctx.getTokenCountAsync(texts.join('\n')) : 0;
    return { floors: texts.length, tokens };
}

// 要总结的范围 [from, to)。保留部分从 user 楼层开头，所以实际保留的层数 ≥ 设定值
function computeRange(meta, keepLast) {
    const chat = SillyTavern.getContext().chat || [];
    const from = Math.min(meta.summarizedUpTo, chat.length);
    let to = chat.length - Math.max(0, keepLast);
    if (keepLast > 0) {
        while (to > from && !chat[to]?.is_user) to--;
    }
    return to > from ? { from, to } : null;
}

function buildTranscript(range, includeHidden = false) {
    const chat = SillyTavern.getContext().chat || [];
    const parts = [];
    for (let i = range.from; i < range.to; i++) {
        const m = chat[i];
        if (!m || (m.is_system && !includeHidden)) continue;
        parts.push(`${m.name}: ${m.mes}`);
    }
    return parts.join('\n\n');
}

/* ---------------- 生成 ---------------- */

// 酒馆助手在主页面暴露的全局对象；没装或还没加载好时返回 null
function getTH() {
    const th = globalThis.TavernHelper;
    return th && typeof th.generateRaw === 'function' ? th : null;
}

// 酒馆助手的其他接口（世界书、楼层消息）；没有时返回 null
function getTHApi(name) {
    const fn = globalThis.TavernHelper?.[name];
    return typeof fn === 'function' ? fn.bind(globalThis.TavernHelper) : null;
}

// 原生 generateRaw 在不同版本里参数形式不同（对象 / 位置参数），先按函数形态猜，失败再换另一种
async function callNativeRaw(prompt, systemPrompt) {
    const gen = SillyTavern.getContext().generateRaw;
    const asObject = () => gen({ prompt, systemPrompt });
    const asArgs = () => gen(prompt, null, false, false, systemPrompt);
    const objectFirst = gen.length === 0;
    const first = objectFirst ? asObject : asArgs;
    const second = objectFirst ? asArgs : asObject;
    try {
        const r = await first();
        if (typeof r === 'string' && r.trim()) return r;
    } catch (err) {
        console.warn('[总结助手] 第一种调用形式失败，改用另一种', err);
    }
    return await second();
}

// 酒馆「连接配置」（Connection Manager 扩展）里保存的配置列表
function getProfiles() {
    const list = SillyTavern.getContext().extensionSettings?.connectionManager?.profiles;
    return Array.isArray(list) ? list : [];
}

let lastFetchUrl = ''; // 仅本次页面会话内记住，不保存

function getMaxTokens() {
    const v = getSettings().apiMaxTokens;
    return Number.isFinite(v) && v > 0 ? v : DEFAULTS.apiMaxTokens;
}

// 用连接配置生成（地址、Key、模型都沿用配置里的）
async function callProfile(profileId, transcript, systemPrompt, signal) {
    const svc = SillyTavern.getContext().ConnectionManagerRequestService;
    const model = getSettings().apiProfileModel.trim();
    if (!svc?.sendRequest) throw new Error('没找到酒馆的连接配置请求服务（需要启用 Connection Manager 扩展）');
    if (!getProfiles().some((p) => p.id === profileId)) throw new Error('所选的连接配置已不存在，请重新选择');
    const result = await svc.sendRequest(
        profileId,
        [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: transcript },
        ],
        getMaxTokens(),
        { signal },
        model ? { model } : undefined,
    );
    return typeof result === 'string' ? result : (result?.content ?? '');
}

// 优先用酒馆助手的 generateRaw（可自定义提示词顺序、可取消）；没有酒馆助手时退回原生
async function callRaw(transcript, systemPrompt, generationId, signal) {
    const th = getTH();
    const s = getSettings();
    if (s.apiMode === 'custom' && s.apiProfileId) {
        return await callProfile(s.apiProfileId, transcript, systemPrompt, signal);
    }
    if (s.apiMode === 'custom') {
        if (!th) throw new Error('额外 API 需要酒馆助手，当前没检测到');
        if (!s.apiUrl.trim() || !s.apiModel.trim()) throw new Error('额外 API 还没填完整（需要地址和模型）');
    }
    if (th) {
        const config = {
            generation_id: generationId,
            should_silence: true, // 不占用酒馆的停止按钮，由我们自己的“取消生成”控制
            ordered_prompts: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: transcript },
            ],
        };
        if (s.apiMode === 'custom') {
            config.custom_api = {
                apiurl: s.apiUrl.trim(),
                key: s.apiKey.trim(),
                model: s.apiModel.trim(),
                source: s.apiSource,
                max_tokens: getMaxTokens(),
            };
        }
        const result = await th.generateRaw(config);
        return typeof result === 'string' ? result : (result?.content ?? '');
    }
    return await callNativeRaw(transcript, systemPrompt);
}

// 生成中的等待窗口；onCancel 为空时不显示取消按钮
function showBusy(message, onCancel) {
    const overlay = document.createElement('div');
    overlay.className = 'shelper-overlay';
    shieldOverlay(overlay);
    const box = document.createElement('div');
    box.className = 'shelper-modal shelper-busy';
    const text = document.createElement('div');
    text.className = 'shelper-modal-title';
    text.textContent = message;
    box.appendChild(text);
    if (onCancel) {
        const btn = document.createElement('div');
        btn.className = 'menu_button';
        btn.textContent = '取消生成';
        btn.addEventListener('click', () => {
            text.textContent = '正在取消…';
            btn.remove();
            onCancel();
        });
        box.appendChild(btn);
    }
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    return { close: () => overlay.remove() };
}

// 返回总结文本；用户点了“取消生成”则返回 null；失败抛错
async function generateSummary(range, prompt, opts = {}) {
    let transcript = buildTranscript(range, opts.includeHidden);
    if (!transcript.trim()) throw new Error('这个范围里没有可总结的内容');
    if (opts.prevText) {
        transcript = `【此前的剧情总结，仅供衔接，不要重复其中的内容】\n${opts.prevText}\n\n【需要总结的对话】\n${transcript}`;
    }
    const th = getTH();
    const id = `shelper_${Date.now()}`;
    let cancelled = false;
    const ac = new AbortController();
    const st = getSettings();
    const viaProfile = st.apiMode === 'custom' && !!st.apiProfileId;
    const canCancel = viaProfile || (th && typeof th.stopGenerationById === 'function');
    const busy = showBusy(
        opts.label || '正在生成总结…',
        canCancel
            ? () => {
                  cancelled = true;
                  ac.abort();
                  try {
                      th?.stopGenerationById?.(id);
                  } catch (err) {
                      console.warn('[总结助手] 取消失败', err);
                  }
              }
            : null,
    );
    try {
        const out = String((await callRaw(transcript, prompt, id, ac.signal)) ?? '').trim();
        if (cancelled) return null;
        if (!out) throw new Error('模型返回了空内容');
        return out;
    } catch (err) {
        if (cancelled) return null;
        throw err;
    } finally {
        busy.close();
    }
}

// 失败时让用户选择重试或取消；取消返回 null
async function generateWithRetry(range, prompt, opts = {}) {
    while (true) {
        try {
            return await generateSummary(range, prompt, opts);
        } catch (err) {
            console.error('[总结助手] 生成失败', err);
            const r = await openModal({
                heading: '生成失败',
                message: String(err?.message || err),
                buttons: [
                    { id: 'retry', label: '重试', primary: true },
                    { id: 'cancel', label: '取消' },
                ],
                escapeId: 'cancel',
            });
            if (r.id !== 'retry') return null;
        }
    }
}

/* ---------------- 弹窗（自制，方便平板上编辑） ---------------- */

function openModal({ heading, message = '', fields = [], buttons, escapeId }) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'shelper-overlay';
        shieldOverlay(overlay);
        const box = document.createElement('div');
        box.className = 'shelper-modal';

        const title = document.createElement('div');
        title.className = 'shelper-modal-title';
        title.textContent = heading;
        box.appendChild(title);

        const body = document.createElement('div');
        body.className = 'shelper-modal-body';
        if (message) {
            const p = document.createElement('div');
            p.className = 'shelper-modal-msg';
            p.textContent = message;
            body.appendChild(p);
        }

        const inputs = {};
        for (const f of fields) {
            if (f.type === 'checkbox') {
                const row = document.createElement('label');
                row.className = 'shelper-modal-field shelper-modal-check';
                const box2 = document.createElement('input');
                box2.type = 'checkbox';
                box2.checked = !!f.value;
                const t = document.createElement('span');
                t.textContent = f.label;
                row.append(box2, t);
                inputs[f.key] = box2;
                body.appendChild(row);
                continue;
            }
            const wrap = document.createElement(f.collapsed ? 'details' : 'div');
            wrap.className = 'shelper-modal-field' + (f.grow ? ' grow' : '');
            const label = document.createElement(f.collapsed ? 'summary' : 'div');
            label.className = 'shelper-modal-label';
            label.textContent = f.label;
            wrap.appendChild(label);
            const el = document.createElement(f.type === 'input' ? 'input' : f.type === 'select' ? 'select' : 'textarea');
            el.className = 'text_pole';
            if (f.type === 'input') el.type = f.password ? 'password' : f.numeric ? 'number' : 'text';
            else if (f.type === 'select') {
                for (const [v, l] of f.options) {
                    const o = document.createElement('option');
                    o.value = v;
                    o.textContent = l;
                    el.appendChild(o);
                }
            } else el.rows = f.rows || 6;
            el.value = f.value ?? '';
            wrap.appendChild(el);
            inputs[f.key] = el;
            body.appendChild(wrap);
        }
        box.appendChild(body);

        const bar = document.createElement('div');
        bar.className = 'shelper-modal-buttons';

        const onKey = (e) => {
            if (e.key === 'Escape' && escapeId) {
                e.stopPropagation();
                finish(escapeId);
            }
        };
        const finish = (id) => {
            document.removeEventListener('keydown', onKey, true);
            const values = {};
            for (const k of Object.keys(inputs)) values[k] = inputs[k].type === 'checkbox' ? inputs[k].checked : inputs[k].value;
            overlay.remove();
            resolve({ id, values });
        };
        document.addEventListener('keydown', onKey, true);

        for (const b of buttons) {
            const btn = document.createElement('div');
            btn.className = 'menu_button' + (b.primary ? ' shelper-primary' : '');
            btn.textContent = b.label;
            btn.addEventListener('click', () => finish(b.id));
            bar.appendChild(btn);
        }
        box.appendChild(bar);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
    });
}

/* ---------------- 总结流程 ---------------- */

// 内置默认条目：常驻（蓝灯）、系统、@D 深度 998
function defaultEntry(name, text, order) {
    return {
        name,
        enabled: true,
        strategy: { type: 'constant' },
        position: { type: 'at_depth', role: 'system', depth: 998, order },
        content: text,
    };
}

// 写入世界书：复制模板条目，只替换标题、内容、顺序；返回写入用的顺序值
async function writeToWorldbook(name, text) {
    const s = getSettings();
    const book = s.worldbookName;
    if (!book) throw new Error('还没有选目标世界书（扩展设置 → 总结助手）');
    const getWorldbook = getTHApi('getWorldbook');
    const createEntries = getTHApi('createWorldbookEntries');
    if (!getWorldbook || !createEntries) throw new Error('没检测到酒馆助手的世界书接口，无法写入');

    const order = Number.isFinite(s.nextOrder) ? s.nextOrder : DEFAULTS.nextOrder;
    let entry;
    const tpl = s.templateUid == null ? null : (await getWorldbook(book)).find((e) => e.uid === s.templateUid);
    if (tpl) {
        entry = structuredClone(tpl);
        delete entry.uid;
        entry.name = name;
        entry.content = text;
        entry.enabled = true;
        entry.position = { ...entry.position, order };
    } else {
        if (s.templateUid != null) toastr.warning('没找到所选的模板条目，改用内置默认', '总结助手');
        entry = defaultEntry(name, text, order);
    }
    await createEntries(book, [entry]);
    s.nextOrder = order + 1;
    saveSettings();
    return order;
}

// 隐藏 [from, to) 里还没隐藏的楼层
async function hideFloors(range) {
    const ctx = SillyTavern.getContext();
    const chat = ctx.chat || [];
    const ids = [];
    for (let i = range.from; i < Math.min(range.to, chat.length); i++) {
        if (!chat[i].is_system) ids.push(i);
    }
    if (!ids.length) return;
    const setMsgs = getTHApi('setChatMessages');
    if (setMsgs) {
        await setMsgs(ids.map((message_id) => ({ message_id, is_hidden: true })), { refresh: 'affected' });
    } else {
        for (const i of ids) chat[i].is_system = true; // 与 /hide 的效果一致
        if (typeof ctx.saveChat === 'function') await ctx.saveChat();
    }
}

// 收尾：登记总结、推进进度、清掉草稿
async function finishCommit(name, text, range, order) {
    const ctx = SillyTavern.getContext();
    const meta = getMeta();
    meta.summaries.push({ name, text, from: range.from, to: range.to, time: Date.now(), written: true, order });
    meta.summarizedUpTo = Math.max(meta.summarizedUpTo || 0, Math.min(range.to, (ctx.chat || []).length));
    meta.draft = null;
    await saveMeta();
    toastr.success(`已写入世界书并隐藏楼层：${name}`, '总结助手');
}

// 写入世界书 → 隐藏楼层 → 登记。任一步失败都不推进进度，草稿保留；已写入的不会重复写
async function commitSummary(name, text, range) {
    const meta = getMeta();
    meta.draft = { ...(meta.draft || {}), range, text, name };
    try {
        if (!meta.draft.written) {
            meta.draft.order = await writeToWorldbook(name, text);
            meta.draft.written = true;
            await saveMeta();
        }
        await hideFloors(range);
        await finishCommit(name, text, range, meta.draft.order);
        return true;
    } catch (err) {
        console.error('[总结助手] 保存失败', err);
        await saveMeta();
        toastr.error(`保存失败：${err?.message || err}`, '总结助手');
        return false;
    }
}

// 编辑 / 确认 / 重新生成的循环。batch 为空是普通流程（草稿存在 meta.draft）；
// 批量流程传 { chunk, index, total, allowSaveAll }（文本存在 chunk 里，不产生 meta.draft）
// 返回 { status: 'saved' | 'saveall' | 'later' | 'drop', name, text }
async function reviewDraft({ range, name, text, prompt, opts = {}, batch = null }) {
    const meta = getMeta();
    const ctx = SillyTavern.getContext();
    while (true) {
        const buttons = [
            { id: 'ok', label: '确认保存', primary: true },
            ...(batch?.allowSaveAll ? [{ id: 'saveall', label: '保存这份，其余全部直接保存' }] : []),
            { id: 'regen', label: '重新生成' },
            { id: 'later', label: batch ? '暂停批量（保留进度）' : '稍后' },
            { id: 'drop', label: batch ? '放弃这份并停止' : '放弃' },
        ];
        const r = await openModal({
            heading: `总结 · #${range.from} – #${range.to - 1}` + (batch ? ` · 第 ${batch.index + 1}/${batch.total} 份` : ''),
            message: '可以直接修改标题和内容，确认后保存。',
            fields: [
                { key: 'name', label: '标题', type: 'input', value: name },
                { key: 'text', label: '总结内容', type: 'textarea', value: text, rows: 12, grow: true },
                { key: 'prompt', label: '本次提示词（只影响“重新生成”）', type: 'textarea', value: prompt, rows: 6, collapsed: true },
            ],
            buttons,
            escapeId: 'later',
        });
        name = r.values.name.trim() || name;
        const edited = r.values.text;
        prompt = r.values.prompt;

        if (r.id === 'ok' || r.id === 'saveall') {
            if (!edited.trim()) {
                toastr.warning('总结内容是空的', '总结助手');
                text = edited;
                continue;
            }
            text = edited.trim();
            if (await commitSummary(name, text, range)) return { status: r.id === 'ok' ? 'saved' : 'saveall', name, text };
            continue; // 失败：回到编辑窗口，草稿还在
        }
        if (r.id === 'regen') {
            const g = await generateWithRetry(range, prompt, opts);
            text = g ?? edited;
            if (batch) batch.chunk.text = text;
            else meta.draft = { range, text, name };
            await saveMeta();
            continue;
        }
        if (r.id === 'later') {
            if (batch) {
                batch.chunk.text = edited;
                if (!meta.draft?.written) meta.draft = null;
                toastr.info('批量已暂停，再次点「批量总结」可继续', '总结助手');
            } else {
                meta.draft = { range, text: edited, name };
                toastr.info('草稿已保留，下一次回复后会再提醒', '总结助手');
            }
            await saveMeta();
            return { status: 'later', name, text: edited };
        }
        // drop
        if (batch) {
            batch.chunk.text = null;
            if (!meta.draft?.written) meta.draft = null;
        } else {
            meta.draft = null;
            meta.skipUntil = (ctx.chat || []).length + SKIP_FLOORS;
        }
        await saveMeta();
        return { status: 'drop', name, text: edited };
    }
}

async function startFlow() {
    if (flowActive) return;
    flowActive = true;
    try {
        const ctx = SillyTavern.getContext();
        const s = getSettings();
        const meta = getMeta();

        const range = meta.draft?.range ?? computeRange(meta, s.keepLast);
        if (!range) {
            toastr.warning('没有可总结的楼层（可能是保留层数太多，或还没有新内容）', '总结助手');
            return;
        }

        // 已写入世界书、只差隐藏楼层的草稿：直接重试收尾
        if (meta.draft?.written) {
            await commitSummary(meta.draft.name, meta.draft.text, range);
            return;
        }

        const prompt = s.summaryPrompt;
        const name = meta.draft?.name ?? `总结${meta.summaries.length + 1}`;
        let text = meta.draft?.text ?? null;

        if (text === null) {
            text = await generateWithRetry(range, prompt);
            if (text === null) return;
            meta.draft = { range, text, name };
            await saveMeta();
        }
        await reviewDraft({ range, name, text, prompt });
    } catch (err) {
        console.error('[总结助手] 流程出错', err);
        toastr.error('总结流程出错，详情见控制台', '总结助手');
    } finally {
        flowActive = false;
        refreshStatus();
    }
}

/* ---------------- 批量总结 ---------------- */

// 把 [from, to) 切成每份约 size 层；每份的起点对齐到你的发言，退不回去就往后找
function planChunks(from, to, size, includeHidden) {
    const chat = SillyTavern.getContext().chat || [];
    const chunks = [];
    let start = from;
    while (start < to) {
        let end = Math.min(start + size, to);
        if (end < to) {
            let e = end;
            while (e > start + 1 && !chat[e]?.is_user) e--;
            if (e > start && chat[e]?.is_user) end = e;
            else {
                e = end;
                while (e < to && !chat[e]?.is_user) e++;
                end = e;
            }
        }
        if (buildTranscript({ from: start, to: end }, includeHidden).trim()) {
            chunks.push({ from: start, to: end, text: null, done: false });
        }
        start = end;
    }
    return chunks;
}

// 弹窗设置 → 返回批量计划；取消返回 null
async function setupBatch(meta) {
    const ctx = SillyTavern.getContext();
    const s = getSettings();
    const chat = ctx.chat || [];
    const def = computeRange(meta, s.keepLast);
    const defTo = def ? def.to : Math.max(0, chat.length - s.keepLast);
    const defFrom = meta.summarizedUpTo || 0;
    const anyHidden = chat.slice(defFrom, defTo).some((m) => m?.is_system);

    const r = await openModal({
        heading: '批量总结',
        message: `当前共 ${chat.length} 层（#0 – #${chat.length - 1}）。把范围切成若干份，每份生成一条总结并写入世界书，写完隐藏对应楼层。`,
        fields: [
            { key: 'from', label: '起始楼层（含）', type: 'input', numeric: true, value: defFrom },
            { key: 'to', label: `结束楼层（不含）；默认已留出最近 ${s.keepLast} 层`, type: 'input', numeric: true, value: defTo },
            { key: 'size', label: '每份大约多少层', type: 'input', numeric: true, value: 20 },
            {
                key: 'mode',
                label: '模式',
                type: 'select',
                value: 'step',
                options: [
                    ['step', '逐份确认：生成一份，检查编辑后保存，再生成下一份'],
                    ['auto', '全部生成完，再逐份检查（也可一键直接保存其余）'],
                ],
            },
            { key: 'hidden', label: '连已隐藏的楼层一起总结（系统消息也会被算进去）', type: 'checkbox', value: anyHidden },
            { key: 'chain', label: '把上一份总结附在下一份的提示里，让前后衔接', type: 'checkbox', value: false },
        ],
        buttons: [
            { id: 'ok', label: '下一步', primary: true },
            { id: 'cancel', label: '取消' },
        ],
        escapeId: 'cancel',
    });
    if (r.id !== 'ok') return null;

    const from = Math.max(0, parseInt(r.values.from, 10));
    const to = Math.min(chat.length, parseInt(r.values.to, 10));
    const size = parseInt(r.values.size, 10);
    if (![from, to, size].every(Number.isFinite) || from >= to || size < 2) {
        toastr.warning('范围或每份层数不对（起始要小于结束，每份至少 2 层）', '总结助手');
        return null;
    }
    const chunks = planChunks(from, to, size, r.values.hidden);
    if (!chunks.length) {
        toastr.warning('这个范围里没有可总结的内容（已隐藏的楼层没勾选的话会被跳过）', '总结助手');
        return null;
    }
    const c = await openModal({
        heading: '确认批量计划',
        message:
            `范围 #${from} – #${to - 1}，共 ${chunks.length} 份（约每份 ${size} 层），` +
            `需要调用 ${chunks.length} 次 API、写入 ${chunks.length} 条世界书条目。\n` +
            `第一份：#${chunks[0].from} – #${chunks[0].to - 1}；最后一份：#${chunks.at(-1).from} – #${chunks.at(-1).to - 1}。`,
        buttons: [
            { id: 'go', label: '开始', primary: true },
            { id: 'cancel', label: '取消' },
        ],
        escapeId: 'cancel',
    });
    if (c.id !== 'go') return null;
    return { mode: r.values.mode, includeHidden: !!r.values.hidden, chainPrev: !!r.values.chain, prompt: s.summaryPrompt, chunks };
}

async function runBatch(batch) {
    const ctx = SillyTavern.getContext();
    const meta = getMeta();
    const total = batch.chunks.length;
    const opts = () => ({ includeHidden: batch.includeHidden });
    const rangeOf = (c) => ({ from: c.from, to: Math.min(c.to, (ctx.chat || []).length) });
    const prevTextFor = (i) => {
        if (!batch.chainPrev) return '';
        for (let j = i - 1; j >= 0; j--) if (batch.chunks[j].text) return batch.chunks[j].text;
        return '';
    };
    const gen = (i) =>
        generateWithRetry(rangeOf(batch.chunks[i]), batch.prompt, {
            ...opts(),
            prevText: prevTextFor(i),
            label: `正在生成总结（${i + 1}/${total}）…`,
        });

    // 全部生成完再检查：先把没生成的都生成好
    if (batch.mode === 'auto') {
        for (let i = 0; i < total; i++) {
            const c = batch.chunks[i];
            if (c.done || c.text) continue;
            const t = await gen(i);
            if (t === null) {
                toastr.info('批量已暂停，已生成的会保留，再次点「批量总结」可继续', '总结助手');
                return;
            }
            c.text = t;
            await saveMeta();
        }
    }

    let saveAll = false;
    for (let i = 0; i < total; i++) {
        const c = batch.chunks[i];
        if (c.done) continue;
        const range = rangeOf(c);

        // 上次已写入世界书、只差隐藏楼层的：先收尾
        if (meta.draft?.written && meta.draft.range?.from === c.from) {
            if (await commitSummary(meta.draft.name, meta.draft.text, range)) {
                c.done = true;
                c.text = meta.summaries.at(-1)?.text ?? c.text;
                await saveMeta();
                continue;
            }
            return;
        }

        if (!c.text) {
            const t = await gen(i);
            if (t === null) {
                toastr.info('批量已暂停，再次点「批量总结」可继续', '总结助手');
                return;
            }
            c.text = t;
            await saveMeta();
        }

        const name = `总结${meta.summaries.length + 1}`;
        if (saveAll) {
            if (!(await commitSummary(name, c.text, range))) {
                toastr.warning('直接保存失败，已暂停；再次点「批量总结」可继续', '总结助手');
                return;
            }
        } else {
            const res = await reviewDraft({
                range,
                name,
                text: c.text,
                prompt: batch.prompt,
                opts: { ...opts(), prevText: prevTextFor(i), label: `正在生成总结（${i + 1}/${total}）…` },
                batch: { chunk: c, index: i, total, allowSaveAll: batch.mode === 'auto' && i < total - 1 },
            });
            if (res.status === 'later' || res.status === 'drop') return;
            c.text = res.text;
            if (res.status === 'saveall') saveAll = true;
        }
        c.done = true;
        await saveMeta();
    }
    meta.batch = null;
    await saveMeta();
    toastr.success(`批量总结完成，共 ${total} 份`, '总结助手');
}

async function startBatch() {
    if (flowActive) return;
    flowActive = true;
    try {
        const ctx = SillyTavern.getContext();
        const meta = getMeta();
        if (!(ctx.chat || []).length) {
            toastr.warning('当前没有聊天内容', '总结助手');
            return;
        }
        if (meta.draft && !(meta.batch && meta.draft.written)) {
            toastr.warning('先处理掉现有的总结草稿（点「开始总结 / 打开草稿」）', '总结助手');
            return;
        }
        let batch = meta.batch;
        if (batch && !batch.chunks.some((c) => !c.done)) batch = null;
        if (batch) {
            const left = batch.chunks.filter((c) => !c.done).length;
            const r = await openModal({
                heading: '有未完成的批量总结',
                message: `共 ${batch.chunks.length} 份，还剩 ${left} 份没保存。`,
                buttons: [
                    { id: 'resume', label: '继续', primary: true },
                    { id: 'reset', label: '丢弃进度并重新设置' },
                    { id: 'cancel', label: '取消' },
                ],
                escapeId: 'cancel',
            });
            if (r.id === 'cancel') return;
            if (r.id === 'reset') {
                batch = null;
                meta.batch = null;
                await saveMeta();
            }
        }
        if (!batch) {
            batch = await setupBatch(meta);
            if (!batch) return;
            meta.batch = batch;
            await saveMeta();
        }
        await runBatch(meta.batch);
    } catch (err) {
        console.error('[总结助手] 批量总结出错', err);
        toastr.error('批量总结出错，详情见控制台', '总结助手');
    } finally {
        flowActive = false;
        refreshStatus();
    }
}

/* ---------------- 触发提醒 ---------------- */

async function maybePrompt() {
    try {
        const s = getSettings();
        if (!s.enabled || flowActive) return;
        const ctx = SillyTavern.getContext();
        if (!ctx.chat?.length) return;
        const meta = getMeta();
        const { tokens } = await countPending(meta);
        refreshStatus();
        if (ctx.chat.length < meta.skipUntil) return;
        const hasDraft = !!meta.draft;
        if (!hasDraft && tokens < s.tokenThreshold) return;

        flowActive = true;
        let r;
        try {
            r = await openModal({
                heading: hasDraft ? '有一份未完成的总结' : '该总结了',
                message: hasDraft
                    ? '上次的总结草稿还保留着，要现在打开吗？'
                    : `未总结的楼层约 ${tokens} token，已达到触发值 ${s.tokenThreshold}。要现在总结吗？`,
                buttons: [
                    { id: 'go', label: hasDraft ? '打开草稿' : '开始总结', primary: true },
                    { id: 'later', label: '稍后' },
                    { id: 'skip', label: hasDraft ? '放弃草稿' : '跳过本轮' },
                ],
                escapeId: 'later',
            });
        } finally {
            flowActive = false;
        }
        if (r.id === 'go') {
            await startFlow();
        } else if (r.id === 'skip') {
            meta.draft = null;
            meta.skipUntil = ctx.chat.length + SKIP_FLOORS;
            await saveMeta();
        }
    } catch (err) {
        console.error('[总结助手] 提醒出错', err);
    }
}

/* ---------------- 二级总结：预设与聊天绑定（v1.0.0 第 1 步） ---------------- */

// 每套预设的字段。后面几步用到的字段先留好位置，第 1 步只在界面里编辑名称、来源书、目标书、模板条目
const L2_PRESET_DEFAULTS = Object.freeze({
    sourceBook: '', // 来源书（一级总结所在）
    targetBook: '', // 目标书（二级总结写入）
    templateUid: null, // 目标书里的模板条目 uid
    triggerCount: 10, // 来源书已启用条目数达到多少时提醒（第 2 步）
    prompt: '', // 二级总结提示词，空则用内置默认（第 3 步）
    startOrder: 100, // 新条目起始顺序（第 5 步）
    closeSource: true, // 完成后默认关闭来源条目（第 4 步）
});

const askedChats = new Set(); // 本次页面会话里已经问过绑定的聊天，不重复问
let askingBind = false;

function getL2() {
    const s = getSettings();
    if (!s.l2 || typeof s.l2 !== 'object') s.l2 = {};
    const l2 = s.l2;
    if (!Array.isArray(l2.presets)) l2.presets = [];
    if (typeof l2.activeId !== 'string') l2.activeId = '';
    if (typeof l2.enabled !== 'boolean') l2.enabled = true; // 二级总结总开关：关掉后不再弹提醒、不再询问绑定，手动打开勾选界面仍可用
    if (!Number.isFinite(l2.popupSeconds) || l2.popupSeconds < 1) l2.popupSeconds = 15; // 提醒弹窗停留秒数（所有预设通用）
    if (!Number.isFinite(l2.maxInputTokens) || l2.maxInputTokens < 0) l2.maxInputTokens = 24000; // 单次发送的 token 提示上限，0 = 不提醒
    if (!l2.bindings || typeof l2.bindings !== 'object') l2.bindings = {}; // 聊天 id → 预设 id
    if (!Array.isArray(l2.backups)) l2.backups = []; // 写入前的自动备份，最新在前
    for (const p of l2.presets) {
        for (const k of Object.keys(L2_PRESET_DEFAULTS)) {
            if (!Object.hasOwn(p, k)) p[k] = L2_PRESET_DEFAULTS[k];
        }
        if (!p.api || typeof p.api !== 'object') p.api = {};
        fillApiCfg(p.api); // 这套预设生成二级总结用的 API
    }
    return l2;
}

function getActivePreset() {
    const l2 = getL2();
    return l2.presets.find((p) => p.id === l2.activeId) || null;
}

function getChatId() {
    const ctx = SillyTavern.getContext();
    return String((typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : ctx.chatId) || '');
}

function newPresetId() {
    return globalThis.crypto?.randomUUID ? crypto.randomUUID() : `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function countBound(l2, presetId) {
    return Object.values(l2.bindings).filter((id) => id === presetId).length;
}

// 来源书/目标书被删除时提示重选
function warnMissingBooks(p) {
    const getNames = getTHApi('getWorldbookNames');
    if (!getNames) return;
    const names = getNames();
    const lost = [];
    if (p.sourceBook && !names.includes(p.sourceBook)) lost.push(`来源书「${p.sourceBook}」`);
    if (p.targetBook && !names.includes(p.targetBook)) lost.push(`目标书「${p.targetBook}」`);
    if (lost.length) toastr.warning(`预设「${p.name}」的${lost.join('、')}已不存在，请重新选择`, '总结助手');
}

async function askPresetName(heading, value = '') {
    const r = await openModal({
        heading,
        fields: [{ key: 'name', label: '预设名称', type: 'input', value }],
        buttons: [
            { id: 'ok', label: '确定', primary: true },
            { id: 'cancel', label: '取消' },
        ],
        escapeId: 'cancel',
    });
    if (r.id !== 'ok') return null;
    const name = r.values.name.trim();
    if (!name) {
        toastr.warning('预设名称不能为空', '总结助手');
        return null;
    }
    return name;
}

function addPreset(name, base = null) {
    const l2 = getL2();
    const p = { ...structuredClone(L2_PRESET_DEFAULTS), api: { ...API_CFG_DEFAULTS }, ...(base ? structuredClone(base) : {}), id: newPresetId(), name };
    l2.presets.push(p);
    l2.activeId = p.id;
    saveSettings();
    return p;
}

// 新聊天还没绑定预设时询问；返回后已处理好绑定与激活
async function askBindForChat(chatId) {
    const l2 = getL2();
    const r = await openModal({
        heading: '这个聊天用哪套二级总结预设？',
        message: `聊天「${chatId}」还没有绑定预设。绑定后，以后打开这个聊天会自动切到它。`,
        fields: [
            {
                key: 'preset',
                label: '预设',
                type: 'select',
                value: l2.activeId,
                options: [...l2.presets.map((p) => [p.id, p.name || '(未命名)']), ['__new', '＋ 新建一套预设']],
            },
        ],
        buttons: [
            { id: 'bind', label: '绑定并使用', primary: true },
            { id: 'once', label: '仅这次使用，不绑定' },
            { id: 'later', label: '稍后再说' },
        ],
        escapeId: 'later',
    });
    if (r.id === 'later') return;
    if (getChatId() !== chatId) return; // 弹窗期间已经换了聊天，结果作废
    let id = r.values.preset;
    if (id === '__new') {
        const name = await askPresetName('新建预设');
        if (!name) return;
        id = addPreset(name).id;
    }
    if (!l2.presets.some((p) => p.id === id)) return;
    switchPreset(id);
    if (r.id === 'bind') l2.bindings[chatId] = id;
    saveSettings();
    renderL2();
    const p = getActivePreset();
    if (p) warnMissingBooks(p);
    setTimeout(checkL2Trigger, 300);
}

// 切换聊天：已绑定 → 自动切预设；未绑定且有预设 → 询问；绑定失效 → 回退为重新选择
async function onChatChanged() {
    try {
        const chatId = getChatId();
        if (!chatId) return;
        const l2 = getL2();
        const boundId = l2.bindings[chatId];
        if (boundId) {
            const p = l2.presets.find((x) => x.id === boundId);
            if (p) {
                switchPreset(p.id);
                saveSettings();
                renderL2();
                warnMissingBooks(p);
                return;
            }
            delete l2.bindings[chatId];
            saveSettings();
            toastr.warning('这个聊天绑定的预设已不存在，请重新选择', '总结助手');
        }
        renderL2();
        if (!l2.enabled || !l2.presets.length || askingBind || askedChats.has(chatId)) return;
        askedChats.add(chatId);
        askingBind = true;
        try {
            await askBindForChat(chatId);
        } finally {
            askingBind = false;
        }
        if (getChatId() !== chatId) await onChatChanged(); // 弹窗期间换了聊天，给新聊天重新走一遍
    } catch (err) {
        console.error('[总结助手] 切换聊天时处理预设出错', err);
    }
}

/* ---- 二级总结：设置界面 ---- */

function fillBookSelect(sel, current) {
    const getNames = getTHApi('getWorldbookNames');
    const names = getNames ? getNames() : [];
    const options = [['', getNames ? '（未选择）' : '（没检测到酒馆助手）'], ...names.map((n) => [n, n])];
    if (current && !names.includes(current)) options.push([current, getNames ? `${current}（已不存在，请重选）` : current]);
    fillSelect(sel, options, current);
}

async function renderL2Templates(p) {
    const options = [['', '（不选，写入时再选）']];
    let value = '';
    const getWorldbook = getTHApi('getWorldbook');
    if (!p.targetBook) options[0][1] = '（先选好目标书，这里会列出它的条目）';
    else if (!getWorldbook) options[0][1] = '（没检测到酒馆助手，读不到目标书条目）';
    if (p.targetBook && getWorldbook) {
        try {
            const entries = await getWorldbook(p.targetBook);
            for (const e of entries) options.push([String(e.uid), e.name || `(无标题 #${e.uid})`]);
            if (!entries.length) options[0][1] = '（目标书里还没有条目，先在里面建一条当模板）';
            if (p.templateUid != null) {
                if (entries.some((e) => e.uid === p.templateUid)) value = String(p.templateUid);
                else {
                    options.push(['__missing', '（原模板条目已不存在，请重选）']);
                    value = '__missing';
                }
            }
        } catch (err) {
            console.warn('[总结助手] 读取目标书失败', err);
            options[0][1] = '（读取目标书失败，请重选目标书）';
        }
    }
    if (getActivePreset()?.id !== p.id) return; // 读取期间已切换预设
    fillSelect($('#l2_tpl'), options, value);
}

function renderL2() {
    if (!document.getElementById('l2_preset')) return;
    renderL2Backups();
    const l2 = getL2();
    $('#l2_enabled').prop('checked', l2.enabled);
    const p = getActivePreset();
    fillSelect(
        $('#l2_preset'),
        [['', l2.presets.length ? '（未选择预设）' : '（还没有预设，先新建一套）'], ...l2.presets.map((x) => [x.id, x.name || '(未命名)'])],
        p ? p.id : '',
    );
    $('#l2_body').toggle(!!p);
    $('#l2_bindbox').toggle(!!p);
    if (!p) return;

    const chatId = getChatId();
    const boundP = chatId ? l2.presets.find((x) => x.id === l2.bindings[chatId]) : null;
    let t;
    if (!chatId) t = '当前没有打开的聊天。';
    else if (boundP?.id === p.id) t = '当前聊天已绑定此预设。';
    else if (boundP) t = `当前聊天绑定的是「${boundP.name}」，现在手动用的是此预设。`;
    else t = '当前聊天还没有绑定预设。';
    $('#l2_bindinfo').text(`${t} 共 ${countBound(l2, p.id)} 个聊天绑定了此预设。`);

    syncApiPanel('l2api', p.api);
    $('#l2_prompt').val(getL2Prompt(p));
    $('#l2_order').val(p.startOrder);
    $('#l2_trigger').val(p.triggerCount);
    $('#l2_secs').val(l2.popupSeconds);
    $('#l2_maxtok').val(l2.maxInputTokens);
    fillBookSelect($('#l2_src'), p.sourceBook);
    fillBookSelect($('#l2_dst'), p.targetBook);
    renderL2Templates(p);
}

function bindL2Panel() {
    bindL2Backups();
    // 展开二级总结时重新读一次目标书的条目（酒馆助手可能比本拓展晚加载）
    $('#l2_header').on('click', () =>
        setTimeout(() => {
            const p = getActivePreset();
            if (p) renderL2Templates(p);
        }, 80),
    );
    bindApiPanel('l2api', () => getActivePreset()?.api);
    $('#l2_enabled').on('change', function () {
        const l2 = getL2();
        l2.enabled = $(this).prop('checked');
        saveSettings();
        if (l2.enabled) setTimeout(checkL2Trigger, 300);
    });
    $('#l2_preset').on('change', function () {
        switchPreset(String($(this).val() || ''));
        renderL2();
        const p = getActivePreset();
        if (p) warnMissingBooks(p);
    });

    $('#l2_new').on('click', async () => {
        const name = await askPresetName('新建预设');
        if (!name) return;
        addPreset(name);
        renderL2();
    });

    $('#l2_copy').on('click', async () => {
        const src = getActivePreset();
        if (!src) return toastr.info('先选一套预设', '总结助手');
        const name = await askPresetName('复制预设（不复制聊天绑定）', `${src.name} 副本`);
        if (!name) return;
        addPreset(name, src);
        renderL2();
    });

    $('#l2_rename').on('click', async () => {
        const p = getActivePreset();
        if (!p) return toastr.info('先选一套预设', '总结助手');
        const name = await askPresetName('重命名预设', p.name);
        if (!name) return;
        p.name = name;
        saveSettings();
        renderL2();
    });

    $('#l2_del').on('click', async () => {
        const p = getActivePreset();
        if (!p) return toastr.info('先选一套预设', '总结助手');
        const l2 = getL2();
        const n = countBound(l2, p.id);
        const r = await openModal({
            heading: '删除预设',
            message: `删除预设「${p.name}」？` + (n ? `绑定了它的 ${n} 个聊天会解除绑定。` : ''),
            buttons: [
                { id: 'ok', label: '删除', primary: true },
                { id: 'cancel', label: '取消' },
            ],
            escapeId: 'cancel',
        });
        if (r.id !== 'ok') return;
        l2.presets = l2.presets.filter((x) => x.id !== p.id);
        for (const k of Object.keys(l2.bindings)) if (l2.bindings[k] === p.id) delete l2.bindings[k];
        const nextId = l2.bindings[getChatId()];
        switchPreset(l2.presets.some((x) => x.id === nextId) ? nextId : '');
        saveSettings();
        renderL2();
    });

    $('#l2_bind').on('click', () => {
        const p = getActivePreset();
        const chatId = getChatId();
        if (!p) return toastr.info('先选一套预设', '总结助手');
        if (!chatId) return toastr.warning('当前没有打开的聊天', '总结助手');
        getL2().bindings[chatId] = p.id;
        saveSettings();
        renderL2();
        toastr.success(`已把当前聊天绑定到「${p.name}」`, '总结助手');
    });

    $('#l2_unbind').on('click', () => {
        const chatId = getChatId();
        const l2 = getL2();
        if (!chatId || !l2.bindings[chatId]) return toastr.info('当前聊天没有绑定', '总结助手');
        delete l2.bindings[chatId];
        saveSettings();
        renderL2();
    });

    $('#l2_src').on('change', function () {
        const p = getActivePreset();
        if (!p) return;
        p.sourceBook = String($(this).val() || '');
        saveSettings();
        warnSameBook(p);
    });

    $('#l2_dst').on('change', function () {
        const p = getActivePreset();
        if (!p) return;
        p.targetBook = String($(this).val() || '');
        p.templateUid = null; // 换目标书后，原模板条目不再适用
        saveSettings();
        warnSameBook(p);
        renderL2Templates(p);
    });

    $('#l2_tpl').on('change', function () {
        const p = getActivePreset();
        const v = String($(this).val());
        if (!p || v === '__missing') return;
        p.templateUid = v === '' ? null : Number(v);
        saveSettings();
    });

    $('#l2_prompt').on('input', function () {
        const p = getActivePreset();
        if (!p) return;
        p.prompt = String($(this).val());
        saveSettings();
    });

    $('#l2_prompt_reset').on('click', () => {
        const p = getActivePreset();
        if (!p) return;
        p.prompt = '';
        $('#l2_prompt').val(DEFAULT_L2_PROMPT);
        saveSettings();
    });

    $('#l2_trigger').on('input', function () {
        const p = getActivePreset();
        const v = parseInt($(this).val(), 10);
        if (!p || !Number.isFinite(v) || v < 0) return;
        p.triggerCount = v;
        l2Notified.delete(p.id);
        saveSettings();
    });

    $('#l2_order').on('input', function () {
        const p = getActivePreset();
        const v = parseInt($(this).val(), 10);
        if (!p || !Number.isFinite(v)) return;
        p.startOrder = v;
        saveSettings();
    });

    $('#l2_maxtok').on('input', function () {
        const v = parseInt($(this).val(), 10);
        if (!Number.isFinite(v) || v < 0) return;
        getL2().maxInputTokens = v;
        saveSettings();
    });

    $('#l2_export').on('click', () => exportL2Presets());
    $('#l2_import').on('click', () => importL2Presets());

    $('#l2_secs').on('input', function () {
        const v = parseInt($(this).val(), 10);
        if (!Number.isFinite(v) || v < 1) return;
        getL2().popupSeconds = v;
        saveSettings();
    });

    $('#l2_open').on('click', () => startL2Flow());

    $('#l2_reload').on('click', () => {
        renderL2();
        const p = getActivePreset();
        if (p) warnMissingBooks(p);
    });
}

/* ---------------- 二级总结：读取与勾选（v1.1.0 第 2 步） ---------------- */

let l2Busy = false; // 勾选界面打开期间，不再弹提醒
let l2Selection = null; // 最近一次确认的勾选：{ presetId, sourceBook, targetBook, src: [uid], dst: [uid] }（第 3 步取用）
const l2Notified = new Map(); // 预设 id → 上次提醒时的已启用条数，同样条数不重复提醒

const entryTitle = (e) => e.name || `(无标题 #${e.uid})`;
const entryLen = (e) => String(e.content ?? '').length;
const lightLabel = (e) => (e.strategy?.type === 'constant' ? '蓝灯' : e.strategy?.type === 'selective' ? '绿灯' : String(e.strategy?.type || '其他'));

async function readBookEntries(book, role) {
    const getWB = getTHApi('getWorldbook');
    if (!getWB) throw new Error('没检测到酒馆助手的世界书接口');
    try {
        return await getWB(book);
    } catch (err) {
        console.warn('[总结助手] 读取世界书失败', err);
        throw new Error(`读取${role}「${book}」失败（可能已被删除，请在设置里重新选择）`);
    }
}

function makeSelectRow(entry, checked, metaText, onChange) {
    const row = document.createElement('label');
    row.className = 'shelper-sel-row' + (entry.enabled === false ? ' off' : '');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = checked;
    cb.addEventListener('change', onChange);
    const main = document.createElement('div');
    main.className = 'shelper-sel-main';
    const title = document.createElement('div');
    title.className = 'shelper-sel-title';
    title.textContent = entryTitle(entry);
    const meta = document.createElement('div');
    meta.className = 'shelper-sel-meta';
    meta.textContent = metaText;
    main.append(title, meta);
    row.append(cb, main);
    return { entry, row, cb };
}

function makeToolBtn(label, onClick) {
    const b = document.createElement('div');
    b.className = 'menu_button';
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
}

// 勾选界面（v2.1.0 精简版）：来源书条目（要整理的）+ 目标书条目（允许改动的）。确认后返回选择，取消返回 null
async function openL2Selection() {
    if (l2Busy) return null;
    const p = getActivePreset();
    if (!p) {
        toastr.warning('先在设置里选一套二级总结预设', '总结助手');
        return null;
    }
    if (!p.sourceBook) {
        toastr.warning('这套预设还没选来源书', '总结助手');
        return null;
    }
    let srcEntries;
    let dstEntries = [];
    try {
        srcEntries = await readBookEntries(p.sourceBook, '来源书');
        if (p.targetBook) dstEntries = await readBookEntries(p.targetBook, '目标书');
    } catch (err) {
        toastr.error(String(err?.message || err), '总结助手');
        return null;
    }

    const prev = l2Selection && l2Selection.presetId === p.id && l2Selection.sourceBook === p.sourceBook && l2Selection.targetBook === p.targetBook ? l2Selection : null;
    const prevSrc = new Set(prev?.src ?? []);
    const prevDst = new Set(prev?.dst ?? []);

    l2Busy = true;
    return await new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'shelper-overlay';
        shieldOverlay(overlay);
        const box = document.createElement('div');
        box.className = 'shelper-modal shelper-l2sel';

        const body = document.createElement('div');
        body.className = 'shelper-modal-body';
        const summary = document.createElement('div');
        summary.className = 'shelper-sel-summary';

        const srcRows = [];
        const dstRows = [];
        const updateSummary = () => {
            const s = srcRows.filter((r) => r.cb.checked);
            const d = dstRows.filter((r) => r.cb.checked);
            const sl = s.reduce((n, r) => n + entryLen(r.entry), 0);
            const dl = d.reduce((n, r) => n + entryLen(r.entry), 0);
            summary.textContent = `来源 ${s.length} 条 · ${sl} 字｜改动 ${d.length} 条 · ${dl} 字｜合计 ${sl + dl} 字`;
        };

        const label = (text) => {
            const el = document.createElement('div');
            el.className = 'shelper-modal-label shelper-l2sel-label';
            el.textContent = text;
            return el;
        };

        // 来源书
        const srcList = document.createElement('div');
        srcList.className = 'shelper-sel-list';
        for (const e of srcEntries) {
            const r = makeSelectRow(e, prevSrc.has(e.uid), `${entryLen(e)} 字 · ${e.enabled ? '已启用' : '已关闭'}`, updateSummary);
            srcRows.push(r);
            srcList.appendChild(r.row);
        }
        if (!srcEntries.length) srcList.textContent = '（来源书里没有条目）';

        // 目标书
        const dstList = document.createElement('div');
        dstList.className = 'shelper-sel-list';
        for (const e of dstEntries) {
            const r = makeSelectRow(e, prevDst.has(e.uid), `${lightLabel(e)} · ${entryLen(e)} 字`, updateSummary);
            dstRows.push(r);
            dstList.appendChild(r.row);
        }
        if (!dstEntries.length) dstList.textContent = p.targetBook ? '（目标书里还没有条目）' : '（还没选目标书）';

        body.append(label(`来源书：${p.sourceBook}`), srcList, label(`目标书：${p.targetBook || '（未选择）'}`), dstList, label('以上条目允许模型改动'));

        const bar = document.createElement('div');
        bar.className = 'shelper-modal-buttons shelper-l2sel-buttons';
        const onKey = (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                finish(null);
            }
        };
        const finish = (result) => {
            document.removeEventListener('keydown', onKey, true);
            l2Busy = false;
            overlay.remove();
            resolve(result);
        };
        document.addEventListener('keydown', onKey, true);
        const confirmWith = (mode) => {
            const src = srcRows.filter((r) => r.cb.checked).map((r) => r.entry.uid);
            const dst = dstRows.filter((r) => r.cb.checked).map((r) => r.entry.uid);
            if (mode === 'generate' && !src.length) return toastr.warning('还没有勾选来源条目', '总结助手');
            if (mode !== 'save' && p.sourceBook && p.sourceBook === p.targetBook) {
                const both = src.filter((u) => dst.includes(u));
                if (both.length) return toastr.warning(`来源书和目标书是同一本，有 ${both.length} 条同时被勾成了「来源」和「允许改动」，请取消其中一边`, '总结助手');
            }
            l2Selection = { presetId: p.id, sourceBook: p.sourceBook, targetBook: p.targetBook, src, dst };
            finish({ selection: l2Selection, mode });
        };
        const ok = makeToolBtn('生成二级总结', () => confirmWith('generate'));
        ok.classList.add('shelper-primary');
        bar.append(
            ok,
            makeToolBtn('手动粘贴模型结果', () => confirmWith('paste')),
            makeToolBtn('仅保存选择', () => confirmWith('save')),
            makeToolBtn('取消', () => finish(null)),
        );

        box.append(body, summary, bar);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
        updateSummary();
    });
}

// 触发提醒：弹窗停留 N 秒后自动消失，底部滑条显示剩余时间；点弹窗进入勾选界面
function showL2Reminder(p, count) {
    document.querySelector('.shelper-toast')?.remove();
    const secs = getL2().popupSeconds;
    const el = document.createElement('div');
    el.className = 'shelper-toast';
    const head = document.createElement('div');
    head.className = 'shelper-toast-head';
    const t = document.createElement('div');
    t.className = 'shelper-toast-title';
    t.textContent = '二级总结：该整理了';
    const x = document.createElement('div');
    x.className = 'shelper-toast-close';
    x.textContent = '×';
    head.append(t, x);
    const text = document.createElement('div');
    text.className = 'shelper-toast-text';
    text.textContent = `来源书「${p.sourceBook}」已启用 ${count} 条（触发值 ${p.triggerCount}）。点这里进入勾选。`;
    const track = document.createElement('div');
    track.className = 'shelper-toast-bar';
    const fill = document.createElement('div');
    fill.className = 'shelper-toast-fill';
    track.appendChild(fill);
    el.append(head, text, track);
    document.body.appendChild(el);

    const close = () => {
        clearTimeout(timer);
        el.remove();
    };
    const timer = setTimeout(close, secs * 1000);
    fill.style.transition = `width ${secs}s linear`;
    requestAnimationFrame(() => requestAnimationFrame(() => (fill.style.width = '0%')));
    x.addEventListener('click', (ev) => {
        ev.stopPropagation();
        close();
    });
    el.addEventListener('click', () => {
        close();
        startL2Flow();
    });
}

async function checkL2Trigger() {
    try {
        if (!getL2().enabled) return;
        const p = getActivePreset();
        if (!p || !p.sourceBook || !(p.triggerCount > 0)) return;
        if (l2Busy || flowActive || askingBind) return;
        const getWB = getTHApi('getWorldbook');
        if (!getWB) return;
        let entries;
        try {
            entries = await getWB(p.sourceBook);
        } catch {
            return; // 来源书读不到（可能已删除），切换预设时已经提示过
        }
        const n = entries.filter((e) => e.enabled).length;
        if (n < p.triggerCount) {
            l2Notified.delete(p.id);
            return;
        }
        if (l2Notified.get(p.id) === n) return;
        l2Notified.set(p.id, n);
        showL2Reminder(p, n);
    } catch (err) {
        console.error('[总结助手] 二级总结触发检查出错', err);
    }
}

/* ---------------- 二级总结：生成与解析（v1.2.0 第 3 步） ---------------- */

const DEFAULT_L2_PROMPT = [
    '请把【来源条目】里的一级总结整理成适合世界书的条目；【已有的整理条目】（带 uid）可以更新，也可以新建条目。',
    '整理时按主题或时间线归并，保留关键事件、人物关系与情绪变化、已确定的设定与约定、尚未解决的线索；用第三人称、过去时，客观简洁，人名与称呼和原文一致。更新已有条目时，把仍然有效的旧内容和新信息融合，content 写更新后的完整全文。',
    '蓝灯（常驻）用于任何时候都需要知道的内容：核心设定、长期关系、主线进展。绿灯（关键词触发）用于只在特定人物、地点或事件出现时才需要的细节，并为它写 3–8 个对话里常会出现的触发词。',
    '只输出一个 JSON 数组，每个元素包含这些字段：action（update 或 create）、uid（update 时填已有条目的 uid 数字）、title、type（blue 或 green）、keys（触发词的字符串数组，绿灯必填）、content。',
].join('\n');

let l2Result = null; // 最近一次写入成功的结果：{ items, templateUid, closeSource, selection, raw, time }

function getL2Prompt(p) {
    return p && String(p.prompt || '').trim() ? p.prompt : DEFAULT_L2_PROMPT;
}

// 发给模型的内容：选中的来源条目 + 勾选的整理条目（带 uid）
function buildL2Input(srcEntries, dstEntries) {
    const parts = [`【来源条目】共 ${srcEntries.length} 条`];
    srcEntries.forEach((e, i) => parts.push(`===== 来源 ${i + 1}：${entryTitle(e)} =====\n${String(e.content ?? '').trim()}`));
    if (dstEntries.length) {
        parts.push(`\n【已有的整理条目】共 ${dstEntries.length} 条（可更新，用 uid 指明）`);
        for (const e of dstEntries) {
            const keys = e.strategy?.type === 'selective' && Array.isArray(e.strategy?.keys) && e.strategy.keys.length ? `\n触发词：${e.strategy.keys.join('、')}` : '';
            parts.push(`===== uid=${e.uid} · ${lightLabel(e)} · ${entryTitle(e)} =====${keys}\n${String(e.content ?? '').trim()}`);
        }
    } else {
        parts.push('\n【已有的整理条目】无，全部新建');
    }
    return parts.join('\n\n');
}

async function loadSelectedEntries(sel) {
    const srcAll = await readBookEntries(sel.sourceBook, '来源书');
    const dstAll = sel.targetBook && sel.dst.length ? await readBookEntries(sel.targetBook, '目标书') : [];
    const srcEntries = srcAll.filter((e) => sel.src.includes(e.uid));
    const dstEntries = dstAll.filter((e) => sel.dst.includes(e.uid));
    const lost = sel.src.length - srcEntries.length + (sel.dst.length - dstEntries.length);
    if (lost) toastr.warning(`有 ${lost} 个勾选的条目已不存在，已略过`, '总结助手');
    return { srcEntries, dstEntries };
}

// 生成一次二级总结；用户点了“取消生成”返回 null；失败抛错
async function generateL2Text(userText, systemPrompt, label) {
    const th = getTH();
    const id = `shelper_l2_${Date.now()}`;
    let cancelled = false;
    const ac = new AbortController();
    const pr = getActivePreset();
    const cfg = pr ? apiCfgRuntime(pr.api, '二级总结的 API ') : getSettings();
    const viaProfile = cfg.apiMode === 'custom' && !!cfg.apiProfileId;
    const canCancel = viaProfile || (th && typeof th.stopGenerationById === 'function');
    const busy = showBusy(
        label,
        canCancel
            ? () => {
                  cancelled = true;
                  ac.abort();
                  try {
                      th?.stopGenerationById?.(id);
                  } catch (err) {
                      console.warn('[总结助手] 取消失败', err);
                  }
              }
            : null,
    );
    try {
        const messages = [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userText },
        ];
        const out = String((await callMessages(messages, id, ac.signal, cfg)) ?? '').trim();
        if (cancelled) return null;
        if (!out) throw new Error('模型返回了空内容');
        return out;
    } catch (err) {
        if (cancelled) return null;
        throw err;
    } finally {
        busy.close();
    }
}

async function generateL2WithRetry(userText, systemPrompt, label) {
    while (true) {
        try {
            return await generateL2Text(userText, systemPrompt, label);
        } catch (err) {
            console.error('[总结助手] 二级总结生成失败', err);
            const r = await openModal({
                heading: '生成失败',
                message: String(err?.message || err),
                buttons: [
                    { id: 'retry', label: '重试', primary: true },
                    { id: 'cancel', label: '取消' },
                ],
                escapeId: 'cancel',
            });
            if (r.id !== 'retry') return null;
        }
    }
}

// 从模型返回里取出 JSON，整理成统一格式；allowed 是本次允许更新的目标书条目 uid
function parseL2Output(raw, allowed) {
    let t = String(raw ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) t = fence[1].trim();
    const tryJson = (s) => {
        try {
            return JSON.parse(s);
        } catch {
            return undefined;
        }
    };
    let data = tryJson(t);
    if (data === undefined) {
        const a = t.indexOf('[');
        const b = t.lastIndexOf(']');
        if (a >= 0 && b > a) data = tryJson(t.slice(a, b + 1));
    }
    if (data === undefined) {
        const c = t.indexOf('{');
        const d = t.lastIndexOf('}');
        if (c >= 0 && d > c) data = tryJson(t.slice(c, d + 1));
    }
    if (data === undefined) throw new Error('返回内容里找不到合法的 JSON');
    if (!Array.isArray(data)) data = Array.isArray(data?.entries) ? data.entries : Array.isArray(data?.items) ? data.items : [data];

    const items = [];
    const warnings = [];
    for (const [i, it] of data.entries()) {
        if (!it || typeof it !== 'object') {
            warnings.push(`第 ${i + 1} 项不是对象，已略过`);
            continue;
        }
        const title = String(it.title ?? it.name ?? '').trim() || `未命名${i + 1}`;
        const content = String(it.content ?? '').trim();
        if (!content) {
            warnings.push(`「${title}」没有内容，已略过`);
            continue;
        }
        let action = /update|更新/i.test(String(it.action ?? '')) ? 'update' : 'create';
        let uid = null;
        if (action === 'update') {
            uid = Number(it.uid);
            if (!allowed.has(uid)) {
                warnings.push(`「${title}」要更新 #${it.uid}，但它没有被勾选为可改动，已改为新建`);
                action = 'create';
                uid = null;
            }
        }
        const type = /green|selective|绿/i.test(String(it.type ?? it.light ?? '')) ? 'green' : 'blue';
        let keys = it.keys ?? it.triggers ?? [];
        if (typeof keys === 'string') keys = keys.split(/[,，、;；\n]/);
        keys = Array.isArray(keys) ? keys.map((k) => String(k).trim()).filter(Boolean) : [];
        if (type === 'green' && !keys.length) warnings.push(`绿灯条目「${title}」没有触发词`);
        items.push({ action, uid, title, type, keys, content });
    }
    const updated = items.filter((x) => x.action === 'update').map((x) => x.uid);
    const dup = updated.filter((u, i) => updated.indexOf(u) !== i);
    if (dup.length) warnings.push(`有多条要更新同一个条目：#${[...new Set(dup)].join('、#')}`);
    if (!items.length) throw new Error('JSON 里没有可用的条目');
    return { items, warnings };
}

// 解析模型返回；失败或手动模式时弹出可编辑窗口：重新解析 / 重新生成 / 放弃。放弃返回 null
async function resolveL2Result({ raw, allowed, canRegen, gen, paste }) {
    let text = raw;
    let msg = paste ? '把模型返回的 JSON 粘贴到下面，点「解析」。' : '';
    let tryParse = !!text.trim();
    while (true) {
        if (tryParse) {
            try {
                return { ...parseL2Output(text, allowed), raw: text };
            } catch (err) {
                msg = `没能解析：${err?.message || err}。可以直接在下面修改后再解析，或重新生成。`;
            }
        }
        const r = await openModal({
            heading: text.trim() ? '解析模型返回' : '手动粘贴模型结果',
            message: msg,
            fields: [{ key: 'text', label: '模型返回的内容', type: 'textarea', value: text, rows: 14, grow: true }],
            buttons: [{ id: 'parse', label: '解析', primary: true }, ...(canRegen ? [{ id: 'regen', label: '重新生成' }] : []), { id: 'drop', label: '放弃' }],
            escapeId: 'drop',
        });
        text = r.values.text;
        if (r.id === 'drop') return null;
        if (r.id === 'regen') {
            const g = await gen();
            if (g !== null) text = g;
        } else if (!text.trim()) {
            msg = '内容是空的，请粘贴模型返回的 JSON。';
        }
        tryParse = !!text.trim();
    }
}

// 勾选 → 生成（或手动粘贴）→ 解析 → 审阅
async function startL2Flow() {
    if (flowActive) {
        toastr.info('正在进行其他总结流程，先处理完再来', '总结助手');
        return;
    }
    flowActive = true;
    try {
        const drawerWasOpen = isExtDrawerOpen();
        const r = await openL2Selection();
        if (!r) {
            reopenExtDrawer(drawerWasOpen);
            return;
        }
        const sel = r.selection;
        if (r.mode === 'save') {
            toastr.success(`已记录选择：来源 ${sel.src.length} 条，允许改动 ${sel.dst.length} 条`, '总结助手');
            return;
        }
        const pr = getActivePreset();
        if (!pr?.targetBook) {
            toastr.warning('这套预设还没选目标书，先在设置里选好再来（勾选已保留）', '总结助手');
            return;
        }
        if (pr.sourceBook === pr.targetBook) {
            const c = await openModal({
                heading: '来源书和目标书是同一本',
                message: '整理结果会写回这本书，写入后关闭来源条目也只作用于你勾选的来源条目。确认要这样做吗？',
                buttons: [
                    { id: 'go', label: '继续', primary: true },
                    { id: 'cancel', label: '返回' },
                ],
                escapeId: 'cancel',
            });
            if (c.id !== 'go') return;
        }
        let srcEntries;
        let dstEntries;
        try {
            ({ srcEntries, dstEntries } = await loadSelectedEntries(sel));
        } catch (err) {
            toastr.error(String(err?.message || err), '总结助手');
            return;
        }
        const prompt = getL2Prompt(getActivePreset());
        const canRegen = srcEntries.length > 0;
        const input = canRegen ? buildL2Input(srcEntries, dstEntries) : '';
        const gen = () => generateL2WithRetry(input, prompt, '正在生成二级总结…');
        if (r.mode === 'generate') {
            const limit = getL2().maxInputTokens;
            let tokens = null;
            if (limit > 0) {
                try {
                    tokens = await SillyTavern.getContext().getTokenCountAsync(`${prompt}\n${input}`);
                } catch (err) {
                    console.warn('[总结助手] 统计 token 失败', err);
                }
            }
            if (tokens !== null && tokens > limit) {
                const c = await openModal({
                    heading: '内容比较长',
                    message: `这次要发给模型的内容约 ${tokens} token，超过了设置的提示上限 ${limit}。条目太多时模型可能漏掉内容，或输出被截断而解析失败，建议少勾几条、分批整理（勾选会保留）。`,
                    buttons: [
                        { id: 'go', label: '仍然生成' },
                        { id: 'back', label: '返回，调整勾选', primary: true },
                    ],
                    escapeId: 'back',
                });
                if (c.id !== 'go') return;
            }
        }
        let raw = '';
        if (r.mode === 'generate') {
            raw = await gen();
            if (raw === null) return;
        }
        const allowed = new Set(dstEntries.map((e) => e.uid));
        let res = await resolveL2Result({ raw, allowed, canRegen, gen, paste: r.mode === 'paste' });
        let init = {};
        while (res) {
            const rv = await reviewL2Result({ res, dstEntries, preset: getActivePreset(), srcCount: sel.src.length, canRegen, init });
            if (!rv) return; // 放弃
            if (rv.status === 'regen') {
                init = {};
                const g = await gen();
                const next = g === null ? null : await resolveL2Result({ raw: g, allowed, canRegen, gen, paste: false });
                if (next) res = next; // 取消生成或放弃解析时，回到当前这份继续审阅
                continue;
            }
            if (await commitL2(rv, sel, getActivePreset())) {
                l2Result = { ...res, ...rv, selection: sel, time: Date.now() };
                break;
            }
            // 写入失败：带着已有的修改回到审阅窗口
            res = { items: rv.items, warnings: [], raw: res.raw };
            init = { templateUid: rv.templateUid, closeSource: rv.closeSource };
        }
    } catch (err) {
        console.error('[总结助手] 二级总结流程出错', err);
        toastr.error('二级总结流程出错，详情见控制台', '总结助手');
    } finally {
        flowActive = false;
        refreshStatus();
    }
}

/* ---------------- 二级总结：审阅窗口（v1.3.0 第 4 步） ---------------- */

const splitKeys = (v) => String(v ?? '').split(/[,，、;；\n]/).map((k) => k.trim()).filter(Boolean);

function mkSelect(options, value) {
    const el = document.createElement('select');
    el.className = 'text_pole';
    for (const [v, l] of options) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = l;
        el.appendChild(o);
    }
    el.value = value;
    return el;
}

function mkField(label, el) {
    const w = document.createElement('div');
    w.className = 'shelper-modal-field';
    const l = document.createElement('div');
    l.className = 'shelper-modal-label';
    l.textContent = label;
    w.append(l, el);
    return w;
}

// 一张卡片 = 一条要写入的条目；全部可编辑，取消勾选「写入」即排除
function makeReviewCard(it, index, dstEntries, dstMap) {
    const card = document.createElement('div');
    card.className = 'shelper-card';

    const head = document.createElement('label');
    head.className = 'shelper-card-head';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = true;
    const ht = document.createElement('span');
    ht.textContent = `第 ${index + 1} 条 · 写入这条`;
    head.append(cb, ht);
    cb.addEventListener('change', () => card.classList.toggle('skipped', !cb.checked));

    const actionSel = mkSelect(
        [['create', '新建'], ...dstEntries.map((e) => [`u${e.uid}`, `更新 #${e.uid}「${entryTitle(e)}」`])],
        it.action === 'update' && dstMap.has(it.uid) ? `u${it.uid}` : 'create',
    );
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'text_pole';
    titleInput.value = it.title;
    const typeSel = mkSelect(
        [
            ['blue', '蓝灯（常驻）'],
            ['green', '绿灯（关键词触发）'],
        ],
        it.type,
    );
    const keysInput = document.createElement('input');
    keysInput.type = 'text';
    keysInput.className = 'text_pole';
    keysInput.value = it.keys.join('、');
    const keysField = mkField('触发词（用顿号或逗号分隔）', keysInput);
    const contentTa = document.createElement('textarea');
    contentTa.className = 'text_pole';
    contentTa.rows = 8;
    contentTa.value = it.content;

    const orig = document.createElement('details');
    orig.className = 'shelper-modal-field';
    const os = document.createElement('summary');
    os.className = 'shelper-modal-label';
    os.textContent = '查看被更新条目的原内容';
    const ot = document.createElement('div');
    ot.className = 'shelper-card-orig';
    orig.append(os, ot);

    const syncAction = () => {
        const v = actionSel.value;
        const e = v.startsWith('u') ? dstMap.get(Number(v.slice(1))) : null;
        orig.style.display = e ? '' : 'none';
        ot.textContent = e ? String(e.content ?? '') : '';
    };
    const syncType = () => {
        keysField.style.display = typeSel.value === 'green' ? '' : 'none';
    };
    actionSel.addEventListener('change', syncAction);
    typeSel.addEventListener('change', syncType);
    syncAction();
    syncType();

    card.append(head, mkField('动作', actionSel), mkField('标题', titleInput), mkField('类型', typeSel), keysField, mkField('内容', contentTa), orig);
    return { card, cb, actionSel, titleInput, typeSel, keysInput, contentTa };
}

// 审阅窗口。返回 { status: 'ok', items, templateUid, closeSource } | { status: 'regen' } | null（放弃）
async function reviewL2Result({ res, dstEntries, preset, srcCount, canRegen, init = {} }) {
    const dstMap = new Map(dstEntries.map((e) => [e.uid, e]));
    let tplEntries = [];
    if (preset.targetBook) {
        try {
            tplEntries = await readBookEntries(preset.targetBook, '目标书');
        } catch (err) {
            toastr.warning(String(err?.message || err), '总结助手');
        }
    }

    return await new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'shelper-overlay';
        shieldOverlay(overlay);
        const box = document.createElement('div');
        box.className = 'shelper-modal';

        const title = document.createElement('div');
        title.className = 'shelper-modal-title';
        title.textContent = `审阅二级总结 · ${res.items.length} 条`;
        const msg = document.createElement('div');
        msg.className = 'shelper-modal-msg';
        msg.textContent =
            '每张卡片都可以直接修改；取消勾选「写入这条」就不会写入。' +
            (preset.targetBook && !tplEntries.length ? '\n目标书里还没有条目，新建的条目会用内置默认设置（常驻、系统、@D 深度 998）。' : '') +
            (res.warnings.length ? `\n\n注意：\n${res.warnings.map((w) => `· ${w}`).join('\n')}` : '');
        const body = document.createElement('div');
        body.className = 'shelper-modal-body';
        const cards = res.items.map((it, i) => makeReviewCard(it, i, dstEntries, dstMap));
        cards.forEach((c) => body.appendChild(c.card));

        // 底部：模板条目、关闭来源条目、按钮
        const foot = document.createElement('div');
        foot.className = 'shelper-card-foot';
        const tplOptions = [['', '（不用模板，用内置默认）'], ...tplEntries.map((e) => [String(e.uid), `${entryTitle(e)}（${lightLabel(e)}）`])];
        const tplWanted = init.templateUid !== undefined ? init.templateUid : preset.templateUid;
        const tplDefault = tplWanted != null && tplEntries.some((e) => e.uid === tplWanted) ? String(tplWanted) : '';
        const tplSel = mkSelect(tplOptions, tplDefault);
        const tplField = mkField('新建条目的模板（除标题、内容、触发词、蓝绿灯外，其余设置沿用它）', tplSel);
        const closeRow = document.createElement('label');
        closeRow.className = 'shelper-modal-field shelper-modal-check';
        const closeCb = document.createElement('input');
        closeCb.type = 'checkbox';
        closeCb.checked = init.closeSource !== undefined ? !!init.closeSource : !!preset.closeSource;
        const closeTxt = document.createElement('span');
        closeTxt.textContent = `完成后关闭已总结的来源条目（${srcCount} 条，只是禁用，不删除）`;
        closeRow.append(closeCb, closeTxt);

        const bar = document.createElement('div');
        bar.className = 'shelper-modal-buttons';
        const finish = (result) => {
            overlay.remove();
            resolve(result);
        };
        const confirm = () => {
            const items = [];
            const seen = new Set();
            for (const [i, c] of cards.entries()) {
                if (!c.cb.checked) continue;
                const v = c.actionSel.value;
                const type = c.typeSel.value;
                const item = {
                    action: v === 'create' ? 'create' : 'update',
                    uid: v === 'create' ? null : Number(v.slice(1)),
                    title: c.titleInput.value.trim(),
                    type,
                    keys: type === 'green' ? splitKeys(c.keysInput.value) : [],
                    content: c.contentTa.value.trim(),
                };
                const n = `第 ${i + 1} 条`;
                if (!item.title) return toastr.warning(`${n}没有标题`, '总结助手');
                if (!item.content) return toastr.warning(`${n}没有内容`, '总结助手');
                if (type === 'green' && !item.keys.length) return toastr.warning(`${n}是绿灯但没有触发词（可改成蓝灯，或补上触发词）`, '总结助手');
                if (item.action === 'update') {
                    if (seen.has(item.uid)) return toastr.warning(`有两条都要更新 #${item.uid}，请改掉其中一条`, '总结助手');
                    seen.add(item.uid);
                }
                items.push(item);
            }
            if (!items.length) return toastr.warning('没有要写入的条目（全部被取消了）', '总结助手');
            finish({ status: 'ok', items, templateUid: tplSel.value === '' ? null : Number(tplSel.value), closeSource: closeCb.checked });
        };
        const ok = makeToolBtn('确认并写入', confirm);
        ok.classList.add('shelper-primary');
        bar.append(ok);
        if (canRegen) bar.append(makeToolBtn('重新生成（丢弃当前修改）', () => finish({ status: 'regen' })));
        bar.append(
            makeToolBtn('放弃', async () => {
                const r = await openModal({
                    heading: '放弃这次整理结果？',
                    message: '当前的修改都会丢掉。',
                    buttons: [
                        { id: 'drop', label: '放弃', primary: true },
                        { id: 'back', label: '返回继续编辑' },
                    ],
                    escapeId: 'back',
                });
                if (r.id === 'drop') finish(null);
            }),
        );

        foot.append(tplField, closeRow, bar);
        box.append(title, msg, body, foot);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
    });
}

/* ---------------- 二级总结：写入与收尾（v1.4.0 第 5 步） ---------------- */

const L2_MAX_BACKUPS = 5;

const fmtTime = (t) => {
    const d = new Date(t);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

function addL2Backup(backup) {
    const l2 = getL2();
    l2.backups.unshift(backup);
    if (l2.backups.length > L2_MAX_BACKUPS) l2.backups.length = L2_MAX_BACKUPS;
    saveSettings();
    renderL2Backups();
}

// 把备份里的条目整本写回（只用于自动回滚和手动恢复）；每本书都会尝试，最后汇总失败的
async function restoreBackupBooks(backup) {
    const updateWorldbook = getTHApi('updateWorldbookWith');
    if (!updateWorldbook) throw new Error('没检测到酒馆助手的 updateWorldbookWith');
    const names = getTHApi('getWorldbookNames')?.() ?? [];
    const failed = [];
    for (const [book, entries] of Object.entries(backup.books)) {
        try {
            if (!names.includes(book)) throw new Error('世界书已不存在');
            await updateWorldbook(book, () => structuredClone(entries));
        } catch (err) {
            console.error(`[总结助手] 恢复「${book}」失败`, err);
            failed.push(`「${book}」：${err?.message || err}`);
        }
    }
    if (failed.length) throw new Error(`这些世界书没能恢复：${failed.join('；')}`);
}

function buildNewEntry(it, tpl, order) {
    let entry;
    if (tpl) {
        entry = structuredClone(tpl);
        delete entry.uid;
        entry.name = it.title;
        entry.content = it.content;
        entry.enabled = true;
        entry.position = { ...entry.position, order };
    } else {
        entry = defaultEntry(it.title, it.content, order);
    }
    // 除标题、内容、顺序、蓝绿灯类型与触发词外，其余设置全部沿用模板
    entry.strategy = { ...(entry.strategy || {}), type: it.type === 'green' ? 'selective' : 'constant', keys: it.type === 'green' ? it.keys : [] };
    return entry;
}

function applyUpdate(e, it) {
    return {
        ...e,
        name: it.title,
        content: it.content,
        strategy: { ...(e.strategy || {}), type: it.type === 'green' ? 'selective' : 'constant', ...(it.type === 'green' ? { keys: it.keys } : {}) },
    };
}

// 写入：先校验并备好全部数据 → 备份 → 新建 → 更新 → 关闭来源条目。写入阶段出错会用备份自动回滚。成功返回 true
async function commitL2(rv, sel, preset) {
    let backup = null;
    let wrote = false;
    try {
        const createEntries = getTHApi('createWorldbookEntries');
        const updateWorldbook = getTHApi('updateWorldbookWith');
        if (!createEntries || !updateWorldbook) throw new Error('没检测到酒馆助手的世界书写入接口（需要 createWorldbookEntries 和 updateWorldbookWith）');
        const target = preset.targetBook;
        if (!target) throw new Error('这套预设还没选目标书');
        const source = preset.sourceBook;

        // 1) 校验与备料（此阶段不写任何东西）
        const tgt = await readBookEntries(target, '目标书');
        const updates = new Map(rv.items.filter((x) => x.action === 'update').map((x) => [x.uid, x]));
        const creates = rv.items.filter((x) => x.action === 'create');
        for (const uid of updates.keys()) {
            if (!tgt.some((e) => e.uid === uid)) throw new Error(`要更新的条目 #${uid} 在目标书里已不存在`);
        }
        let tpl = null;
        if (creates.length && rv.templateUid != null) {
            tpl = tgt.find((e) => e.uid === rv.templateUid);
            if (!tpl) throw new Error('所选的模板条目已不存在，请在审阅窗口重新选择');
        }
        const startOrder = Number.isFinite(preset.startOrder) ? preset.startOrder : 100;
        const newEntries = creates.map((it, i) => buildNewEntry(it, tpl, startOrder + i));

        const closing = rv.closeSource ? new Set(sel.src) : new Set();
        const sameBook = closing.size > 0 && source === target;
        let srcEntries = null;
        if (closing.size) srcEntries = sameBook ? tgt : await readBookEntries(source, '来源书');
        const closeCount = srcEntries ? srcEntries.filter((e) => closing.has(e.uid) && e.enabled).length : 0;

        // 2) 备份写入前的状态
        backup = { id: `bk_${Date.now()}`, time: Date.now(), presetName: preset.name, books: { [target]: structuredClone(tgt) } };
        if (closing.size && !sameBook) backup.books[source] = structuredClone(srcEntries);
        addL2Backup(backup);

        // 3) 写入
        wrote = true;
        if (newEntries.length) await createEntries(target, newEntries);
        if (updates.size || sameBook) {
            await updateWorldbook(target, (entries) =>
                entries.map((e) => {
                    let out = updates.has(e.uid) ? applyUpdate(e, updates.get(e.uid)) : e;
                    if (sameBook && closing.has(e.uid)) out = { ...out, enabled: false };
                    return out;
                }),
            );
        }
        if (closing.size && !sameBook) {
            await updateWorldbook(source, (entries) => entries.map((e) => (closing.has(e.uid) ? { ...e, enabled: false } : e)));
        }

        // 4) 收尾
        preset.startOrder = startOrder + newEntries.length;
        saveSettings();
        l2Notified.delete(preset.id);
        l2Selection = null;
        renderL2();
        const lines = [];
        if (updates.size) lines.push(`更新 ${updates.size} 条：${[...updates.values()].map((x) => x.title).join('、')}`);
        if (newEntries.length) lines.push(`新建 ${newEntries.length} 条（顺序 ${startOrder}–${startOrder + newEntries.length - 1}）：${creates.map((x) => x.title).join('、')}`);
        lines.push(rv.closeSource ? `关闭来源条目 ${closeCount} 条` : '没有关闭来源条目');
        lines.push('写入前的状态已备份，可在设置里恢复或导出。');
        await openModal({
            heading: '二级总结已写入',
            message: lines.join('\n'),
            buttons: [{ id: 'ok', label: '好的', primary: true }],
            escapeId: 'ok',
        });
        return true;
    } catch (err) {
        console.error('[总结助手] 二级总结写入失败', err);
        let note = '没有写入任何内容。';
        if (wrote && backup) {
            try {
                await restoreBackupBooks(backup);
                note = '已自动恢复到写入前的备份。';
            } catch (err2) {
                console.error('[总结助手] 自动回滚失败', err2);
                note = `自动恢复也失败了（${err2?.message || err2}）。请到设置里的备份手动恢复，或先导出备份。`;
            }
        }
        await openModal({
            heading: '写入失败',
            message: `${err?.message || err}\n\n${note}\n已回到审阅窗口，你的修改还在。`,
            buttons: [{ id: 'ok', label: '返回审阅', primary: true }],
            escapeId: 'ok',
        });
        return false;
    }
}

/* ---- 备份：设置界面 ---- */

function renderL2Backups() {
    if (!document.getElementById('l2_backup')) return;
    const list = getL2().backups;
    const options = list.length ? list.map((b) => [b.id, `${fmtTime(b.time)} · ${b.presetName} · ${Object.keys(b.books).join('、')}`]) : [['', '（还没有备份，写入时会自动创建）']];
    fillSelect($('#l2_backup'), options, options[0][0]);
}

function selectedBackup() {
    const id = String($('#l2_backup').val() || '');
    return getL2().backups.find((b) => b.id === id) || null;
}

function bindL2Backups() {
    $('#l2_bk_export').on('click', () => {
        const b = selectedBackup();
        if (!b) return toastr.info('没有可导出的备份', '总结助手');
        const blob = new Blob([JSON.stringify(b, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `old-school-auto-summary-backup-${fmtTime(b.time).replace(/[ :]/g, '-')}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
    });

    $('#l2_bk_restore').on('click', async () => {
        const b = selectedBackup();
        if (!b) return toastr.info('没有可恢复的备份', '总结助手');
        const r = await openModal({
            heading: '恢复备份',
            message: `把 ${Object.keys(b.books).map((n) => `「${n}」`).join('、')} 整本恢复到 ${fmtTime(b.time)} 的状态？\n这之后对这些世界书做的所有改动都会丢掉。建议先在酒馆里导出这些世界书留底。`,
            buttons: [
                { id: 'ok', label: '恢复', primary: true },
                { id: 'cancel', label: '取消' },
            ],
            escapeId: 'cancel',
        });
        if (r.id !== 'ok') return;
        try {
            await restoreBackupBooks(b);
            toastr.success('已恢复', '总结助手');
        } catch (err) {
            console.error('[总结助手] 恢复备份失败', err);
            toastr.error(`恢复失败：${err?.message || err}`, '总结助手');
        }
    });

    $('#l2_bk_del').on('click', () => {
        const b = selectedBackup();
        if (!b) return;
        const l2 = getL2();
        l2.backups = l2.backups.filter((x) => x.id !== b.id);
        saveSettings();
        renderL2Backups();
    });
}

/* ---------------- 二级总结：预设导入导出（v1.5.0 第 6 步） ---------------- */

const L2_PRESET_FILE_TYPE = 'old-school-auto-summary-presets';

function downloadText(filename, text) {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function pickJsonFile() {
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json,text/plain';
        input.addEventListener('change', async () => {
            const f = input.files?.[0];
            resolve(f ? await f.text() : null);
        });
        input.addEventListener('cancel', () => resolve(null));
        input.click();
    });
}

// 只取认识的字段并检查类型；不合格的返回 null
function sanitizePreset(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || !raw.name.trim()) return null;
    const d = L2_PRESET_DEFAULTS;
    const num = (v, def, min = -Infinity) => (typeof v === 'number' && Number.isFinite(v) && v >= min ? v : def);
    return {
        name: raw.name.trim(),
        sourceBook: typeof raw.sourceBook === 'string' ? raw.sourceBook : d.sourceBook,
        targetBook: typeof raw.targetBook === 'string' ? raw.targetBook : d.targetBook,
        templateUid: typeof raw.templateUid === 'number' && Number.isFinite(raw.templateUid) ? raw.templateUid : null,
        triggerCount: num(raw.triggerCount, d.triggerCount, 0),
        prompt: typeof raw.prompt === 'string' ? raw.prompt : d.prompt,
        startOrder: num(raw.startOrder, d.startOrder),
        closeSource: typeof raw.closeSource === 'boolean' ? raw.closeSource : d.closeSource,
        api: sanitizeApiCfg(raw.api),
        l1: sanitizePresetL1(raw.l1),
        chat: sanitizePresetChat(raw.chat),
    };
}

function typedOk(v, d) {
    return typeof v === typeof d && (typeof v !== 'number' || Number.isFinite(v));
}

function sanitizePresetL1(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const o = {};
    for (const k of PRESET_L1_KEYS) {
        const v = raw[k];
        if (k === 'templateUid') {
            if (v === null || (typeof v === 'number' && Number.isFinite(v))) o[k] = v;
        } else if (typedOk(v, DEFAULTS[k])) o[k] = v;
    }
    return o;
}

function sanitizePresetChat(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const o = {};
    for (const k of PRESET_CHAT_KEYS) {
        if (k === 'chatApi') {
            if (raw.chatApi && typeof raw.chatApi === 'object') o.chatApi = sanitizeApiCfg(raw.chatApi);
        } else if (k === 'chatSum') {
            if (raw.chatSum && typeof raw.chatSum === 'object') {
                const t = { ...CHAT_SUM_DEFAULTS };
                for (const key of Object.keys(CHAT_SUM_DEFAULTS)) if (typedOk(raw.chatSum[key], CHAT_SUM_DEFAULTS[key])) t[key] = raw.chatSum[key];
                if (!['same', 'current', 'profile', 'manual'].includes(t.mode)) t.mode = 'same';
                o.chatSum = t;
            }
        } else if (typedOk(raw[k], DEFAULTS[k])) o[k] = raw[k];
    }
    return o;
}

// 导出时清掉所有 API Key
function scrubPresetForExport(rest) {
    const o = structuredClone(rest);
    if (o.api) o.api.key = '';
    if (o.l1) o.l1.apiKey = '';
    if (o.chat) {
        if (o.chat.chatApi) o.chat.chatApi.key = '';
        if (o.chat.chatSum) o.chat.chatSum.key = '';
    }
    return o;
}

function sanitizeApiCfg(raw) {
    const o = { ...API_CFG_DEFAULTS };
    if (raw && typeof raw === 'object') {
        for (const k of ['profileId', 'profileModel', 'url', 'key', 'source', 'model']) if (typeof raw[k] === 'string') o[k] = raw[k];
        if (API_MODES.includes(raw.mode)) o.mode = raw.mode;
        if (typeof raw.maxTokens === 'number' && Number.isFinite(raw.maxTokens) && raw.maxTokens > 0) o.maxTokens = raw.maxTokens;
    }
    return o;
}

// 返回导入的套数；格式不对抛错
function importL2PresetsFromText(text) {
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        throw new Error('不是合法的 JSON');
    }
    const list = Array.isArray(data) ? data : Array.isArray(data?.presets) ? data.presets : [data];
    const clean = list.map(sanitizePreset).filter(Boolean);
    if (!clean.length) throw new Error('里面没有可用的预设（每套至少要有名称）');
    const l2 = getL2();
    const names = new Set(l2.presets.map((p) => p.name));
    for (const c of clean) {
        let name = c.name;
        while (names.has(name)) name += '（导入）';
        names.add(name);
        l2.presets.push({ ...c, name, id: newPresetId() });
    }
    if (!l2.presets.some((p) => p.id === l2.activeId)) switchPreset(l2.presets[0].id);
    saveSettings();
    return clean.length;
}

async function exportL2Presets() {
    mirrorActivePreset();
    const l2 = getL2();
    if (!l2.presets.length) return toastr.info('还没有预设可导出', '总结助手');
    const r = await openModal({
        heading: '导出预设',
        message: '预设里记的是总结助手的全部设置（一级、二级、聊天：世界书名称、提示词、API 设置等）；聊天绑定不会导出，API Key 也不会导出（导入后需要重新填）。',
        fields: [
            {
                key: 'which',
                label: '导出哪些',
                type: 'select',
                value: l2.activeId && l2.presets.length > 1 ? l2.activeId : '__all',
                options: [['__all', `全部预设（${l2.presets.length} 套）`], ...l2.presets.map((p) => [p.id, p.name || '(未命名)'])],
            },
        ],
        buttons: [
            { id: 'file', label: '下载为文件', primary: true },
            { id: 'text', label: '显示文本（复制用）' },
            { id: 'cancel', label: '取消' },
        ],
        escapeId: 'cancel',
    });
    if (r.id === 'cancel') return;
    const list = r.values.which === '__all' ? l2.presets : l2.presets.filter((p) => p.id === r.values.which);
    const json = JSON.stringify({ type: L2_PRESET_FILE_TYPE, version: 1, presets: list.map(({ id, ...rest }) => scrubPresetForExport(rest)) }, null, 2);
    if (r.id === 'file') {
        downloadText(`${L2_PRESET_FILE_TYPE}-${fmtTime(Date.now()).replace(/[ :]/g, '-')}.json`, json);
        return;
    }
    await openModal({
        heading: '预设文本',
        message: '全选复制即可，之后用「导入预设」粘贴回来。',
        fields: [{ key: 'text', label: 'JSON', type: 'textarea', value: json, rows: 14, grow: true }],
        buttons: [{ id: 'ok', label: '关闭', primary: true }],
        escapeId: 'ok',
    });
}

async function importL2Presets() {
    let text = '';
    let msg = '粘贴预设 JSON，或选择导出的文件。同名预设会自动加上「（导入）」。';
    while (true) {
        const r = await openModal({
            heading: '导入预设',
            message: msg,
            fields: [{ key: 'text', label: '预设 JSON', type: 'textarea', value: text, rows: 12, grow: true }],
            buttons: [
                { id: 'ok', label: '导入', primary: true },
                { id: 'file', label: '选择文件…' },
                { id: 'cancel', label: '取消' },
            ],
            escapeId: 'cancel',
        });
        text = r.values.text;
        if (r.id === 'cancel') return;
        if (r.id === 'file') {
            const t = await pickJsonFile();
            if (t !== null) text = t;
            continue;
        }
        try {
            const n = importL2PresetsFromText(text);
            renderL2();
            toastr.success(`已导入 ${n} 套预设`, '总结助手');
            return;
        } catch (err) {
            msg = `导入失败：${err?.message || err}`;
        }
    }
}

function warnSameBook(p) {
    if (p && p.sourceBook && p.sourceBook === p.targetBook) {
        toastr.warning('来源书和目标书是同一本：整理结果会和一级总结混在同一本书里，勾选时注意别把同一条既当来源又当目标', '总结助手');
    }
}

/* ---------------- 通用 API 选择（v2.1.1：二级总结预设、聊天窗口共用） ---------------- */

function fillApiCfg(o) {
    for (const k of Object.keys(API_CFG_DEFAULTS)) if (!Object.hasOwn(o, k)) o[k] = API_CFG_DEFAULTS[k];
    if (!API_MODES.includes(o.mode)) o.mode = 'follow';
    return o;
}

// 转成 callMessages 能用的配置；follow = 沿用一级总结的 API 设置
function apiCfgRuntime(u, where) {
    const maxTokens = Number.isFinite(u.maxTokens) && u.maxTokens > 0 ? u.maxTokens : API_CFG_DEFAULTS.maxTokens;
    if (u.mode === 'current') return { apiMode: 'current', apiMaxTokens: maxTokens };
    if (u.mode === 'profile') {
        if (!u.profileId) throw new Error(`${where}选了「连接配置」，但还没选具体的配置`);
        return { apiMode: 'custom', apiProfileId: u.profileId, apiProfileModel: u.profileModel, apiMaxTokens: maxTokens };
    }
    if (u.mode === 'manual') {
        return { apiMode: 'custom', apiProfileId: '', apiUrl: u.url, apiKey: u.key, apiSource: u.source, apiModel: u.model, apiMaxTokens: maxTokens };
    }
    return getSettings();
}

function apiPanelHtml(px, label) {
    return `
              <label class="shelper-field">
                <span>${label}</span>
                <select id="${px}_mode" class="text_pole">
                  <option value="follow">跟随一级总结的 API</option>
                  <option value="current">当前连接</option>
                  <option value="profile">连接配置</option>
                  <option value="manual">手动填写</option>
                </select>
              </label>
              <div id="${px}_profilebox" style="display:none">
                <label class="shelper-field">
                  <span>使用酒馆「API 连接配置」里保存的配置（沿用其地址、Key、模型）</span>
                  <select id="${px}_profile" class="text_pole"></select>
                </label>
                <label class="shelper-field">
                  <span>模型（留空 = 用所选配置自带的模型）</span>
                  <input type="text" id="${px}_pmodel" class="text_pole">
                </label>
                <label class="shelper-field">
                  <span>拉取到的模型（点选即填入上面）</span>
                  <select id="${px}_pmodellist" class="text_pole"><option value="">（先点“获取模型列表”）</option></select>
                </label>
                <div class="shelper-row">
                  <div id="${px}_pfetch" class="menu_button">获取模型列表</div>
                </div>
              </div>
              <div id="${px}_manualbox" style="display:none">
                <label class="shelper-field">
                  <span>API 地址</span>
                  <input type="text" id="${px}_url" class="text_pole" placeholder="https://.../v1">
                </label>
                <label class="shelper-field">
                  <span>API Key</span>
                  <input type="password" id="${px}_key" class="text_pole" autocomplete="off">
                </label>
                <label class="shelper-field">
                  <span>来源类型</span>
                  <select id="${px}_source" class="text_pole"></select>
                </label>
                <label class="shelper-field">
                  <span>模型</span>
                  <input type="text" id="${px}_model" class="text_pole">
                </label>
                <label class="shelper-field">
                  <span>拉取到的模型（点选即填入上面）</span>
                  <select id="${px}_modellist" class="text_pole"><option value="">（先点“拉取模型列表”）</option></select>
                </label>
                <div class="shelper-row">
                  <div id="${px}_fetch" class="menu_button">拉取模型列表</div>
                </div>
              </div>
              <label class="shelper-field" id="${px}_maxbox" style="display:none">
                <span>最大输出 token</span>
                <input type="number" id="${px}_max" class="text_pole" min="256" step="256">
              </label>`;
}

// 把配置对象里的值填回界面（切换预设、刷新时调用）
function syncApiPanel(px, c) {
    if (!c || !document.getElementById(`${px}_mode`)) return;
    fillApiCfg(c);
    const q = (n) => $(`#${px}_${n}`);
    q('mode').val(c.mode);
    const profiles = getProfiles();
    const options = [['', profiles.length ? '（请选择）' : '（没找到连接配置）'], ...profiles.map((p) => [p.id, p.name || p.id])];
    if (c.profileId && !profiles.some((p) => p.id === c.profileId)) options.push([c.profileId, '（所选配置已不存在）']);
    fillSelect(q('profile'), options, c.profileId);
    q('pmodel').val(c.profileModel);
    q('url').val(c.url);
    q('key').val(c.key);
    q('source').val(c.source);
    q('model').val(c.model);
    q('max').val(c.maxTokens);
    q('profilebox').toggle(c.mode === 'profile');
    q('manualbox').toggle(c.mode === 'manual');
    q('maxbox').toggle(c.mode !== 'follow');
}

// getCfg 每次返回“当前要编辑的那份配置对象”（可能因切换预设而变），没有则忽略
function bindApiPanel(px, getCfg) {
    const q = (n) => $(`#${px}_${n}`);
    const edit = (fn) => {
        const c = getCfg();
        if (!c) return;
        fillApiCfg(c);
        fn(c);
        saveSettings();
    };
    fillSelect(q('source'), API_SOURCES.map((x) => [x, x]), 'openai');
    q('mode').on('change', function () {
        const v = String($(this).val());
        edit((c) => (c.mode = API_MODES.includes(v) ? v : 'follow'));
        syncApiPanel(px, getCfg());
    });
    q('profile').on('change', function () {
        const v = String($(this).val() || '');
        edit((c) => {
            c.profileId = v;
            c.profileModel = ''; // 换配置时清掉模型覆盖，避免模型和配置对不上
        });
        q('pmodel').val('');
    });
    q('pmodel').on('input', function () {
        const v = String($(this).val());
        edit((c) => (c.profileModel = v));
    });
    q('pmodellist').on('change', function () {
        const v = String($(this).val());
        if (!v) return;
        edit((c) => (c.profileModel = v));
        q('pmodel').val(v);
    });
    q('url').on('input', function () {
        const v = String($(this).val());
        edit((c) => (c.url = v));
    });
    q('key').on('input', function () {
        const v = String($(this).val());
        edit((c) => (c.key = v));
    });
    q('source').on('change', function () {
        const v = String($(this).val());
        edit((c) => (c.source = v));
    });
    q('model').on('input', function () {
        const v = String($(this).val());
        edit((c) => (c.model = v));
    });
    q('modellist').on('change', function () {
        const v = String($(this).val());
        if (!v) return;
        edit((c) => (c.model = v));
        q('model').val(v);
    });
    q('max').on('input', function () {
        const n = parseInt($(this).val(), 10);
        if (!Number.isFinite(n) || n <= 0) return;
        edit((c) => (c.maxTokens = n));
    });
    q('pfetch').on('click', async () => {
        const c = getCfg();
        if (!c) return toastr.info('先选一套预设', '总结助手');
        const getModels = getTHApi('getModelList');
        if (!getModels) return toastr.warning('没检测到酒馆助手，无法获取模型列表', '总结助手');
        const prof = getProfiles().find((p) => p.id === c.profileId);
        const r = await openModal({
            heading: '获取模型列表',
            message: '连接配置里的 Key 读不到，这里临时填一次地址和 Key，只用于这次获取，不会保存。',
            fields: [
                { key: 'url', label: 'API 地址', type: 'input', value: prof?.['api-url'] || lastFetchUrl },
                { key: 'key', label: 'API Key', type: 'input', password: true, value: '' },
            ],
            buttons: [
                { id: 'ok', label: '获取', primary: true },
                { id: 'cancel', label: '取消' },
            ],
            escapeId: 'cancel',
        });
        if (r.id !== 'ok') return;
        const url = r.values.url.trim();
        if (!url) return toastr.warning('地址不能为空', '总结助手');
        lastFetchUrl = url;
        try {
            const list = await getModels({ apiurl: url, key: r.values.key.trim() });
            if (!Array.isArray(list) || !list.length) return toastr.warning('没有拉取到模型', '总结助手');
            fillSelect(q('pmodellist'), [['', `（共 ${list.length} 个，点选）`], ...list.map((m) => [m, m])], '');
            toastr.success(`拉取到 ${list.length} 个模型`, '总结助手');
        } catch (err) {
            console.error('[总结助手] 获取模型列表失败', err);
            toastr.error(`获取失败：${err?.message || err}`, '总结助手');
        }
    });
    q('fetch').on('click', async () => {
        const c = getCfg();
        if (!c) return toastr.info('先选一套预设', '总结助手');
        const getModels = getTHApi('getModelList');
        if (!getModels) return toastr.warning('没检测到酒馆助手，无法拉取模型列表', '总结助手');
        if (!String(c.url).trim()) return toastr.warning('先填 API 地址', '总结助手');
        try {
            const list = await getModels({ apiurl: String(c.url).trim(), key: String(c.key).trim() });
            if (!Array.isArray(list) || !list.length) return toastr.warning('没有拉取到模型', '总结助手');
            fillSelect(q('modellist'), [['', `（共 ${list.length} 个，点选）`], ...list.map((m) => [m, m])], '');
            toastr.success(`拉取到 ${list.length} 个模型`, '总结助手');
        } catch (err) {
            console.error('[总结助手] 拉取模型列表失败', err);
            toastr.error(`拉取失败：${err?.message || err}`, '总结助手');
        }
    });
}

/* ---- 弹窗与拓展面板 ---- */

// 弹窗挂在页面最外层，酒馆会把“点弹窗”当成“点了拓展面板外面”而收起面板；这里拦住这类事件，别让它冒泡出去
function shieldOverlay(el) {
    for (const t of ['mousedown', 'mouseup', 'click', 'touchstart', 'touchend', 'pointerdown', 'pointerup']) {
        el.addEventListener(t, (e) => e.stopPropagation());
    }
}

const isExtDrawerOpen = () => $('#rm_extensions_block').hasClass('openDrawer');

// 保险：万一面板还是被收起了，关弹窗后把它重新打开
function reopenExtDrawer(wasOpen) {
    if (!wasOpen) return;
    setTimeout(() => {
        if (isExtDrawerOpen()) return;
        $('#extensions-settings-button .drawer-toggle').trigger('click');
    }, 200);
}

/* ---------------- 设置面板 ---------------- */

function setStatus(text) {
    const el = document.getElementById('shelper_status');
    if (el) el.textContent = text;
}

async function refreshStatus() {
    try {
        const s = getSettings();
        const meta = getMeta();
        const { floors, tokens } = await countPending(meta);
        setStatus(
            [
                `未总结的可见楼层 ${floors} 层，约 ${tokens} token（触发值 ${s.tokenThreshold}）；`,
                `已总结 ${meta.summarizedUpTo} 层${meta.draft ? '；有未完成的草稿' : ''}；`,
                `酒馆助手：${getTH() ? '已检测到' : '未检测到（用原生生成）'}；`,
                `目标世界书：${s.worldbookName || '未选择'}；`,
                `生成用：${s.apiMode === 'custom' ? (s.apiProfileId ? '连接配置' + (s.apiProfileModel ? `（模型 ${s.apiProfileModel}）` : '') : '额外 API') : '当前连接'}`,
            ].join('\n'),
        );
    } catch (err) {
        console.error('[总结助手] 统计失败', err);
        setStatus('统计失败，详情见控制台');
    }
}

function fillSelect(sel, options, current) {
    sel.empty();
    for (const [value, label] of options) sel.append($('<option>').val(value).text(label));
    sel.val(current);
}

// 连接配置下拉
function loadProfiles() {
    const s = getSettings();
    const profiles = getProfiles();
    const options = [['', profiles.length ? '（手动填写下面的）' : '（没找到连接配置，手动填写）'], ...profiles.map((p) => [p.id, p.name || p.id])];
    if (s.apiProfileId && !profiles.some((p) => p.id === s.apiProfileId)) options.push([s.apiProfileId, '（所选配置已不存在）']);
    fillSelect($('#shelper_profile'), options, s.apiProfileId);
}

// 世界书下拉：名单来自酒馆助手
function loadBooks() {
    const s = getSettings();
    const getNames = getTHApi('getWorldbookNames');
    const names = getNames ? getNames() : [];
    const options = [['', getNames ? '（未选择）' : '（没检测到酒馆助手）'], ...names.map((n) => [n, n])];
    if (s.worldbookName && !names.includes(s.worldbookName)) options.push([s.worldbookName, `${s.worldbookName}（不存在）`]);
    fillSelect($('#shelper_book'), options, s.worldbookName);
}

// 模板条目下拉：列出所选世界书的条目
async function loadTemplates() {
    const s = getSettings();
    const options = [['', '（不用模板，使用内置默认）']];
    const getWorldbook = getTHApi('getWorldbook');
    if (s.worldbookName && getWorldbook) {
        try {
            for (const e of await getWorldbook(s.worldbookName)) options.push([String(e.uid), e.name || `(无标题 #${e.uid})`]);
        } catch (err) {
            console.warn('[总结助手] 读取世界书失败', err);
            options[0][1] = '（读取世界书失败）';
        }
    }
    fillSelect($('#shelper_tpl'), options, s.templateUid == null ? '' : String(s.templateUid));
}

function buildPanel() {
    const s = getSettings();
    const html = `
    <div class="shelper-settings">
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>Old-School-Auto-Summary</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <label class="checkbox_label">
            <input type="checkbox" id="shelper_enabled">
            <span>启用</span>
          </label>
          <label class="shelper-field">
            <span>预设（保存总结助手的全部设置：一级、二级、聊天；与聊天绑定，切换聊天会自动切到它绑定的预设）</span>
            <select id="l2_preset" class="text_pole"></select>
          </label>
          <div class="shelper-row-grid">
            <div id="l2_new" class="menu_button">新建</div>
            <div id="l2_copy" class="menu_button">复制</div>
            <div id="l2_rename" class="menu_button">重命名</div>
            <div id="l2_del" class="menu_button">删除</div>
          </div>
          <div class="shelper-row-grid">
            <div id="l2_export" class="menu_button">导出预设</div>
            <div id="l2_import" class="menu_button">导入预设</div>
          </div>
          <div id="l2_bindbox" style="display:none">
            <div id="l2_bindinfo" class="shelper-status"></div>
            <div class="shelper-row-grid">
              <div id="l2_bind" class="menu_button">绑定当前聊天</div>
              <div id="l2_unbind" class="menu_button">解除当前聊天绑定</div>
            </div>
          </div>
          <div class="inline-drawer shelper-l2">
            <div class="inline-drawer-toggle inline-drawer-header">
              <b>一级总结</b>
              <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
          <label class="shelper-field">
            <span>触发 token 数</span>
            <input type="number" id="shelper_threshold" class="text_pole" min="1000" step="500">
          </label>
          <label class="shelper-field">
            <span>至少保留最后几层（会对齐到 user 楼层）</span>
            <input type="number" id="shelper_keep" class="text_pole" min="0" step="1">
          </label>
          <label class="shelper-field">
            <span>总结提示词</span>
            <textarea id="shelper_prompt" class="text_pole shelper-prompt" rows="14"></textarea>
          </label>
          <label class="shelper-field">
            <span>生成总结用的 API</span>
            <select id="shelper_apimode" class="text_pole">
              <option value="current">当前连接</option>
              <option value="custom">额外 API</option>
            </select>
          </label>
          <div id="shelper_apibox" style="display:none">
            <label class="shelper-field">
              <span>使用酒馆「API 连接配置」里保存的配置（沿用其地址、Key、模型）</span>
              <select id="shelper_profile" class="text_pole"></select>
            </label>
            <label class="shelper-field">
              <span>最大输出 token（额外 API 生成总结时使用）</span>
              <input type="number" id="shelper_maxtokens" class="text_pole" min="256" step="256">
            </label>
            <div id="shelper_pbox">
              <label class="shelper-field">
                <span>模型（留空 = 用所选配置自带的模型）</span>
                <input type="text" id="shelper_pmodel" class="text_pole">
              </label>
              <label class="shelper-field">
                <span>拉取到的模型（点选即填入上面）</span>
                <select id="shelper_pmodellist" class="text_pole"><option value="">（先点“获取模型列表”）</option></select>
              </label>
              <div class="shelper-row">
                <div id="shelper_pfetch" class="menu_button">获取模型列表</div>
              </div>
            </div>
            <div id="shelper_manual">
            <label class="shelper-field">
              <span>API 地址</span>
              <input type="text" id="shelper_apiurl" class="text_pole" placeholder="https://.../v1">
            </label>
            <label class="shelper-field">
              <span>API Key</span>
              <input type="password" id="shelper_apikey" class="text_pole" autocomplete="off">
            </label>
            <label class="shelper-field">
              <span>来源类型</span>
              <select id="shelper_apisource" class="text_pole"></select>
            </label>
            <label class="shelper-field">
              <span>模型</span>
              <input type="text" id="shelper_apimodel" class="text_pole">
            </label>
            <label class="shelper-field">
              <span>拉取到的模型（点选即填入上面）</span>
              <select id="shelper_modellist" class="text_pole"><option value="">（先点“拉取模型列表”）</option></select>
            </label>
            <div class="shelper-row">
              <div id="shelper_fetchmodels" class="menu_button">拉取模型列表</div>
            </div>
            </div>
          </div>
          <label class="shelper-field">
            <span>目标世界书</span>
            <select id="shelper_book" class="text_pole"></select>
          </label>
          <label class="shelper-field">
            <span>模板条目（新总结条目复制它，只换标题、内容、顺序；不选则用内置默认）</span>
            <select id="shelper_tpl" class="text_pole"></select>
          </label>
          <label class="shelper-field">
            <span>下一条总结条目的顺序值（每写入一条自动 +1）</span>
            <input type="number" id="shelper_order" class="text_pole" step="1">
          </label>
          <div class="shelper-row">
            <div id="shelper_reload" class="menu_button">刷新世界书列表</div>
          </div>
          <div class="shelper-row">
            <div id="shelper_start" class="menu_button">开始总结 / 打开草稿</div>
            <div id="shelper_batch" class="menu_button">批量总结（补总结前面的楼层）</div>
            <div id="shelper_count" class="menu_button">统计当前楼层</div>
          </div>
          <div class="shelper-row">
            <div id="shelper_reset" class="menu_button">恢复默认提示词</div>
            <div id="shelper_clear" class="menu_button">重置本聊天的总结进度</div>
          </div>
            </div>
          </div>
          <div class="inline-drawer shelper-l2">
            <div id="l2_header" class="inline-drawer-toggle inline-drawer-header">
              <b>二级总结</b>
              <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
              <label class="checkbox_label">
                <input type="checkbox" id="l2_enabled">
                <span>启用二级总结（关掉后不再弹提醒、不再询问绑定；手动打开勾选界面仍可用）</span>
              </label>
              <div id="l2_body" style="display:none">
                <label class="shelper-field">
                  <span>来源书（一级总结所在的世界书）</span>
                  <select id="l2_src" class="text_pole"></select>
                </label>
                <label class="shelper-field">
                  <span>目标书（二级总结写入的世界书）</span>
                  <select id="l2_dst" class="text_pole"></select>
                </label>
                <label class="shelper-field">
                  <span>模板条目（来自目标书；新条目复制它，写入前还可再改）</span>
                  <select id="l2_tpl" class="text_pole"></select>
                </label>
                <label class="shelper-field">
                  <span>二级总结提示词（改动自动存入当前预设）</span>
                  <textarea id="l2_prompt" class="text_pole shelper-prompt" rows="12"></textarea>
                </label>
                <div class="shelper-row">
                  <div id="l2_prompt_reset" class="menu_button">恢复默认提示词</div>
                </div>
${apiPanelHtml('l2api', '生成总结用的 API（保存在预设里）')}
                <label class="shelper-field">
                  <span>触发条数（来源书里已启用的条目数达到它时弹出提醒；0 = 不提醒）</span>
                  <input type="number" id="l2_trigger" class="text_pole" min="0" step="1">
                </label>
                <label class="shelper-field">
                  <span>新条目起始顺序（依次 +1；每次写入后自动后移）</span>
                  <input type="number" id="l2_order" class="text_pole" step="1">
                </label>
                <label class="shelper-field">
                  <span>提醒弹窗停留秒数（所有预设通用）</span>
                  <input type="number" id="l2_secs" class="text_pole" min="1" step="1">
                </label>
                <label class="shelper-field">
                  <span>单次发送的 token 提示上限（超过时提醒分批整理；0 = 不提醒；所有预设通用）</span>
                  <input type="number" id="l2_maxtok" class="text_pole" min="0" step="1000">
                </label>
                <div class="shelper-row">
                  <div id="l2_open" class="menu_button">打开勾选界面</div>
                  <div id="l2_reload" class="menu_button">刷新世界书列表</div>
                </div>
              </div>
              <label class="shelper-field">
                <span>写入前的自动备份（保留最近 ${L2_MAX_BACKUPS} 份，所有预设通用）</span>
                <select id="l2_backup" class="text_pole"></select>
              </label>
              <div class="shelper-row-grid">
                <div id="l2_bk_export" class="menu_button">导出</div>
                <div id="l2_bk_restore" class="menu_button">恢复</div>
                <div id="l2_bk_del" class="menu_button">删除</div>
              </div>
            </div>
          </div>
          <div class="inline-drawer shelper-l2">
            <div class="inline-drawer-toggle inline-drawer-header">
              <b>聊天窗口（整理世界书）</b>
              <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
              <div class="shelper-status">聊天记录存在这个浏览器里，可在窗口的「历史」里导出。</div>
              <div class="shelper-row">
                <div id="shelper_chat_open" class="menu_button">打开聊天窗口</div>
              </div>
${apiPanelHtml('chatapi', '聊天用的 API')}
              <label class="shelper-field">
                <span>聊天系统提示词</span>
                <textarea id="shelper_chat_prompt" class="text_pole shelper-prompt" rows="6"></textarea>
              </label>
              <div class="shelper-row">
                <div id="shelper_chat_prompt_reset" class="menu_button">恢复默认提示词</div>
              </div>
              <label class="shelper-field">
                <span>世界书修改提议的格式说明（接在系统提示词后面一起发给模型）</span>
                <textarea id="shelper_chat_proposal" class="text_pole shelper-prompt" rows="6"></textarea>
              </label>
              <div class="shelper-row">
                <div id="shelper_chat_proposal_reset" class="menu_button">恢复默认格式说明</div>
              </div>
              <label class="shelper-field">
                <span>上下文上限（token；0 = 不限制。统计系统提示词、摘要、世界书和未压缩的聊天）</span>
                <input type="number" id="shelper_chat_max" class="text_pole" min="0" step="1000">
              </label>
              <label class="checkbox_label">
                <input type="checkbox" id="shelper_chat_auto">
                <span>超过上限时自动压缩较早的聊天（先弹出摘要给你看、可修改）</span>
              </label>
              <label class="shelper-field">
                <span>压缩时至少保留最近几条消息（一问一答算两条）</span>
                <input type="number" id="shelper_chat_keep" class="text_pole" min="0" step="1">
              </label>
              <label class="shelper-field">
                <span>摘要提示词</span>
                <textarea id="shelper_chat_sumprompt" class="text_pole shelper-prompt" rows="6"></textarea>
              </label>
              <div class="shelper-row">
                <div id="shelper_chat_sumprompt_reset" class="menu_button">恢复默认摘要提示词</div>
              </div>
              <label class="shelper-field">
                <span>摘要用的 API</span>
                <select id="shelper_sum_mode" class="text_pole">
                  <option value="same">和聊天相同（聊天窗口上面选的 API）</option>
                  <option value="current">当前连接</option>
                  <option value="profile">连接配置</option>
                  <option value="manual">手动填写</option>
                </select>
              </label>
              <div id="shelper_sum_profilebox" style="display:none">
                <label class="shelper-field">
                  <span>连接配置</span>
                  <select id="shelper_sum_profile" class="text_pole"></select>
                </label>
                <label class="shelper-field">
                  <span>模型（留空 = 用所选配置自带的模型）</span>
                  <input type="text" id="shelper_sum_pmodel" class="text_pole">
                </label>
              </div>
              <div id="shelper_sum_manualbox" style="display:none">
                <label class="shelper-field">
                  <span>API 地址</span>
                  <input type="text" id="shelper_sum_url" class="text_pole" placeholder="https://.../v1">
                </label>
                <label class="shelper-field">
                  <span>API Key</span>
                  <input type="password" id="shelper_sum_key" class="text_pole" autocomplete="off">
                </label>
                <label class="shelper-field">
                  <span>来源类型</span>
                  <select id="shelper_sum_source" class="text_pole"></select>
                </label>
                <label class="shelper-field">
                  <span>模型</span>
                  <input type="text" id="shelper_sum_model" class="text_pole">
                </label>
              </div>
              <label class="shelper-field" id="shelper_sum_maxbox" style="display:none">
                <span>摘要最大输出 token</span>
                <input type="number" id="shelper_sum_max" class="text_pole" min="256" step="256">
              </label>
            </div>
          </div>
          <div id="shelper_status" class="shelper-status"></div>
        </div>
      </div>
    </div>`;
    $('#extensions_settings2').append(html);

    $('#shelper_enabled').prop('checked', s.enabled).on('change', function () {
        s.enabled = $(this).prop('checked');
        saveSettings();
    });
    $('#shelper_threshold').val(s.tokenThreshold).on('input', function () {
        const v = parseInt($(this).val(), 10);
        if (Number.isFinite(v) && v > 0) {
            s.tokenThreshold = v;
            saveSettings();
            refreshStatus();
        }
    });
    $('#shelper_keep').val(s.keepLast).on('input', function () {
        const v = parseInt($(this).val(), 10);
        if (Number.isFinite(v) && v >= 0) {
            s.keepLast = v;
            saveSettings();
        }
    });
    $('#shelper_prompt').val(s.summaryPrompt).on('input', function () {
        s.summaryPrompt = String($(this).val());
        saveSettings();
    });
    const syncApiBox = () => {
        $('#shelper_apibox').toggle(s.apiMode === 'custom');
        $('#shelper_manual').toggle(!s.apiProfileId);
        $('#shelper_pbox').toggle(!!s.apiProfileId);
    };
    $('#shelper_maxtokens').val(s.apiMaxTokens).on('input', function () {
        const v = parseInt($(this).val(), 10);
        if (Number.isFinite(v) && v > 0) {
            s.apiMaxTokens = v;
            saveSettings();
        }
    });
    $('#shelper_pmodel').val(s.apiProfileModel).on('input', function () {
        s.apiProfileModel = String($(this).val());
        saveSettings();
    });
    $('#shelper_pmodellist').on('change', function () {
        const v = String($(this).val());
        if (!v) return;
        s.apiProfileModel = v;
        $('#shelper_pmodel').val(v);
        saveSettings();
    });
    $('#shelper_pfetch').on('click', async () => {
        const getModels = getTHApi('getModelList');
        if (!getModels) return toastr.warning('没检测到酒馆助手，无法获取模型列表', '总结助手');
        const prof = getProfiles().find((p) => p.id === s.apiProfileId);
        const r = await openModal({
            heading: '获取模型列表',
            message: '连接配置里的 Key 读不到，这里临时填一次地址和 Key，只用于这次获取，不会保存。',
            fields: [
                { key: 'url', label: 'API 地址', type: 'input', value: prof?.['api-url'] || lastFetchUrl },
                { key: 'key', label: 'API Key', type: 'input', password: true, value: '' },
            ],
            buttons: [
                { id: 'ok', label: '获取', primary: true },
                { id: 'cancel', label: '取消' },
            ],
            escapeId: 'cancel',
        });
        if (r.id !== 'ok') return;
        const url = r.values.url.trim();
        if (!url) return toastr.warning('地址不能为空', '总结助手');
        lastFetchUrl = url;
        try {
            const list = await getModels({ apiurl: url, key: r.values.key.trim() });
            if (!Array.isArray(list) || !list.length) return toastr.warning('没有拉取到模型', '总结助手');
            fillSelect($('#shelper_pmodellist'), [['', `（共 ${list.length} 个，点选）`], ...list.map((m) => [m, m])], '');
            toastr.success(`拉取到 ${list.length} 个模型`, '总结助手');
        } catch (err) {
            console.error('[总结助手] 获取模型列表失败', err);
            toastr.error(`获取失败：${err?.message || err}`, '总结助手');
        }
    });
    $('#shelper_profile').on('change', function () {
        s.apiProfileId = String($(this).val() || '');
        s.apiProfileModel = ''; // 换配置时清掉模型覆盖，避免模型和配置对不上
        $('#shelper_pmodel').val('');
        saveSettings();
        syncApiBox();
    });
    $('#shelper_apimode').val(s.apiMode).on('change', function () {
        s.apiMode = $(this).val() === 'custom' ? 'custom' : 'current';
        saveSettings();
        syncApiBox();
    });
    syncApiBox();
    $('#shelper_apiurl').val(s.apiUrl).on('input', function () {
        s.apiUrl = String($(this).val());
        saveSettings();
    });
    $('#shelper_apikey').val(s.apiKey).on('input', function () {
        s.apiKey = String($(this).val());
        saveSettings();
    });
    fillSelect($('#shelper_apisource'), API_SOURCES.map((v) => [v, v]), s.apiSource);
    $('#shelper_apisource').on('change', function () {
        s.apiSource = String($(this).val());
        saveSettings();
    });
    $('#shelper_apimodel').val(s.apiModel).on('input', function () {
        s.apiModel = String($(this).val());
        saveSettings();
    });
    $('#shelper_modellist').on('change', function () {
        const v = String($(this).val());
        if (!v) return;
        s.apiModel = v;
        $('#shelper_apimodel').val(v);
        saveSettings();
    });
    $('#shelper_fetchmodels').on('click', async () => {
        const getModels = getTHApi('getModelList');
        if (!getModels) return toastr.warning('没检测到酒馆助手，无法拉取模型列表', '总结助手');
        if (!s.apiUrl.trim()) return toastr.warning('先填 API 地址', '总结助手');
        try {
            const list = await getModels({ apiurl: s.apiUrl.trim(), key: s.apiKey.trim() });
            if (!Array.isArray(list) || !list.length) return toastr.warning('没有拉取到模型', '总结助手');
            fillSelect($('#shelper_modellist'), [['', `（共 ${list.length} 个，点选）`], ...list.map((m) => [m, m])], '');
            toastr.success(`拉取到 ${list.length} 个模型`, '总结助手');
        } catch (err) {
            console.error('[总结助手] 拉取模型列表失败', err);
            toastr.error(`拉取失败：${err?.message || err}`, '总结助手');
        }
    });
    $('#shelper_order').val(s.nextOrder).on('input', function () {
        const v = parseInt($(this).val(), 10);
        if (Number.isFinite(v)) {
            s.nextOrder = v;
            saveSettings();
        }
    });
    $('#shelper_book').on('change', async function () {
        s.worldbookName = String($(this).val() || '');
        s.templateUid = null;
        saveSettings();
        await loadTemplates();
    });
    $('#shelper_tpl').on('change', function () {
        const v = String($(this).val());
        s.templateUid = v === '' ? null : Number(v);
        saveSettings();
    });
    $('#shelper_reload').on('click', async () => {
        syncApiPanel('chatapi', getChatApi());
        loadProfiles();
        syncApiBox();
        loadBooks();
        await loadTemplates();
    });
    loadProfiles();
    syncApiBox();
    loadBooks();
    loadTemplates();
    $('#shelper_reset').on('click', () => {
        s.summaryPrompt = DEFAULT_PROMPT;
        $('#shelper_prompt').val(DEFAULT_PROMPT);
        saveSettings();
    });
    $('#shelper_count').on('click', refreshStatus);
    $('#shelper_start').on('click', () => startFlow());
    $('#shelper_batch').on('click', () => startBatch());
    bindL2Panel();
    renderL2();
    bindApiPanel('chatapi', getChatApi);
    syncApiPanel('chatapi', getChatApi());
    $('#shelper_chat_prompt').val(s.chatSystemPrompt).on('input', function () {
        s.chatSystemPrompt = String($(this).val());
        saveSettings();
        scheduleChatTokens();
    });
    $('#shelper_chat_prompt_reset').on('click', () => {
        s.chatSystemPrompt = DEFAULT_CHAT_PROMPT;
        $('#shelper_chat_prompt').val(DEFAULT_CHAT_PROMPT);
        saveSettings();
        scheduleChatTokens();
    });
    $('#shelper_chat_proposal').val(s.chatProposalPrompt).on('input', function () {
        s.chatProposalPrompt = String($(this).val());
        saveSettings();
        scheduleChatTokens();
    });
    $('#shelper_chat_proposal_reset').on('click', () => {
        s.chatProposalPrompt = DEFAULT_CHAT_PROPOSAL_PROMPT;
        $('#shelper_chat_proposal').val(DEFAULT_CHAT_PROPOSAL_PROMPT);
        saveSettings();
        scheduleChatTokens();
    });
    const posInt = (v) => {
        const n = parseInt(v, 10);
        return Number.isFinite(n) && n >= 0 ? n : null;
    };
    $('#shelper_chat_max').val(s.chatMaxTokens).on('input', function () {
        const n = posInt($(this).val());
        if (n === null) return;
        s.chatMaxTokens = n;
        saveSettings();
        scheduleChatTokens();
    });
    $('#shelper_chat_auto').prop('checked', s.chatAutoCompress).on('change', function () {
        s.chatAutoCompress = $(this).prop('checked');
        saveSettings();
    });
    $('#shelper_chat_keep').val(s.chatKeepLast).on('input', function () {
        const n = posInt($(this).val());
        if (n === null) return;
        s.chatKeepLast = n;
        saveSettings();
    });
    $('#shelper_chat_sumprompt').val(s.chatSumPrompt).on('input', function () {
        s.chatSumPrompt = String($(this).val());
        saveSettings();
    });
    $('#shelper_chat_sumprompt_reset').on('click', () => {
        s.chatSumPrompt = DEFAULT_CHAT_SUM_PROMPT;
        $('#shelper_chat_sumprompt').val(DEFAULT_CHAT_SUM_PROMPT);
        saveSettings();
    });
    const sum = getChatSum();
    const syncSumBoxes = () => {
        $('#shelper_sum_profilebox').toggle(sum.mode === 'profile');
        $('#shelper_sum_manualbox').toggle(sum.mode === 'manual');
        $('#shelper_sum_maxbox').toggle(sum.mode !== 'same');
    };
    const loadSumProfiles = () => {
        const profiles = getProfiles();
        const options = [['', profiles.length ? '（请选择）' : '（没找到连接配置）'], ...profiles.map((p) => [p.id, p.name || p.id])];
        if (sum.profileId && !profiles.some((p) => p.id === sum.profileId)) options.push([sum.profileId, '（所选配置已不存在）']);
        fillSelect($('#shelper_sum_profile'), options, sum.profileId);
    };
    fillSelect($('#shelper_sum_source'), API_SOURCES.map((x) => [x, x]), sum.source);
    $('#shelper_sum_mode').val(sum.mode).on('change', function () {
        sum.mode = String($(this).val());
        saveSettings();
        if (sum.mode === 'profile') loadSumProfiles();
        syncSumBoxes();
    });
    $('#shelper_sum_profile').on('change', function () {
        sum.profileId = String($(this).val() || '');
        saveSettings();
    });
    $('#shelper_sum_pmodel').val(sum.profileModel).on('input', function () {
        sum.profileModel = String($(this).val());
        saveSettings();
    });
    $('#shelper_sum_url').val(sum.url).on('input', function () {
        sum.url = String($(this).val());
        saveSettings();
    });
    $('#shelper_sum_key').val(sum.key).on('input', function () {
        sum.key = String($(this).val());
        saveSettings();
    });
    $('#shelper_sum_source').on('change', function () {
        sum.source = String($(this).val());
        saveSettings();
    });
    $('#shelper_sum_model').val(sum.model).on('input', function () {
        sum.model = String($(this).val());
        saveSettings();
    });
    $('#shelper_sum_max').val(sum.maxTokens).on('input', function () {
        const n = parseInt($(this).val(), 10);
        if (!Number.isFinite(n) || n <= 0) return;
        sum.maxTokens = n;
        saveSettings();
    });
    loadSumProfiles();
    syncSumBoxes();
    // 切换预设后，把一级、聊天的设置重新填回界面
    syncMainPanelFn = () => {
        $('#shelper_threshold').val(s.tokenThreshold);
        $('#shelper_keep').val(s.keepLast);
        $('#shelper_prompt').val(s.summaryPrompt);
        $('#shelper_apimode').val(s.apiMode);
        $('#shelper_maxtokens').val(s.apiMaxTokens);
        $('#shelper_pmodel').val(s.apiProfileModel);
        $('#shelper_apiurl').val(s.apiUrl);
        $('#shelper_apikey').val(s.apiKey);
        $('#shelper_apisource').val(s.apiSource);
        $('#shelper_apimodel').val(s.apiModel);
        $('#shelper_order').val(s.nextOrder);
        loadProfiles();
        syncApiBox();
        loadBooks();
        loadTemplates();
        $('#shelper_chat_prompt').val(s.chatSystemPrompt);
        $('#shelper_chat_proposal').val(s.chatProposalPrompt);
        $('#shelper_chat_max').val(s.chatMaxTokens);
        $('#shelper_chat_auto').prop('checked', s.chatAutoCompress);
        $('#shelper_chat_keep').val(s.chatKeepLast);
        $('#shelper_chat_sumprompt').val(s.chatSumPrompt);
        $('#shelper_sum_mode').val(sum.mode);
        $('#shelper_sum_pmodel').val(sum.profileModel);
        $('#shelper_sum_url').val(sum.url);
        $('#shelper_sum_key').val(sum.key);
        $('#shelper_sum_source').val(sum.source);
        $('#shelper_sum_model').val(sum.model);
        $('#shelper_sum_max').val(sum.maxTokens);
        loadSumProfiles();
        syncSumBoxes();
        syncApiPanel('chatapi', getChatApi());
        scheduleChatTokens();
        refreshStatus();
    };
    $('#shelper_chat_open').on('click', () => openChatWindow());
    $('#shelper_clear').on('click', async () => {
        if (!window.confirm('清空本聊天已保存的总结、草稿和进度？')) return;
        const meta = getMeta();
        meta.summarizedUpTo = 0;
        meta.draft = null;
        meta.summaries = [];
        meta.skipUntil = 0;
        await saveMeta();
        refreshStatus();
    });
}

/* ---------------- 聊天窗口（v2.0.0 第 1 步：窗口、世界书开关、聊天记录） ---------------- */

const CHAT_DB_NAME = 'shelper_chat';
const CHAT_STORE = 'chats';

const chatMem = new Map(); // 聊天 id → 聊天
const chatBookCache = new Map(); // 书名 → 条目（打开窗口、点刷新、每次发送前会重读）
const chatDrafts = new Map(); // 聊天 id → 输入框里还没发的文字
let chatDbP = null;
let chatLoaded = false;
let chatDbWarned = false;
let chatCur = null; // 当前聊天
let chatUi = null; // 窗口元素
let chatBusy = false;
let chatBusyLabel = '';
let chatAbort = null;
let chatGenId = '';
let chatTokTimer = null;
let chatTokSeq = 0;

const cEl = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
};

const cBtn = (label, onClick, cls = '') => {
    const b = cEl('div', 'shelper-cbtn' + (cls ? ` ${cls}` : ''), label);
    b.addEventListener('click', onClick);
    return b;
};

/* ---- 存储：浏览器 IndexedDB（聊天记录较大，不放进酒馆设置） ---- */

function chatDb() {
    if (!chatDbP) {
        chatDbP = new Promise((resolve) => {
            try {
                if (!globalThis.indexedDB) return resolve(null);
                const req = indexedDB.open(CHAT_DB_NAME, 1);
                req.onupgradeneeded = () => {
                    if (!req.result.objectStoreNames.contains(CHAT_STORE)) req.result.createObjectStore(CHAT_STORE, { keyPath: 'id' });
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
                req.onblocked = () => resolve(null);
            } catch (err) {
                console.warn('[总结助手] 打开聊天存储失败', err);
                resolve(null);
            }
        });
    }
    return chatDbP;
}

async function chatTx(mode, fn) {
    const db = await chatDb();
    if (!db) return null;
    return await new Promise((resolve, reject) => {
        const tx = db.transaction(CHAT_STORE, mode);
        const req = fn(tx.objectStore(CHAT_STORE));
        tx.oncomplete = () => resolve(req ? req.result : null);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}

function warnChatDb() {
    if (chatDbWarned) return;
    chatDbWarned = true;
    toastr.warning('浏览器存储不可用，聊天记录只在本次页面有效', '总结助手');
}

async function chatLoadAll() {
    if (chatLoaded) return;
    chatLoaded = true;
    try {
        if (!(await chatDb())) return warnChatDb();
        const all = await chatTx('readonly', (st) => st.getAll());
        for (const c of all || []) {
            if (c && c.id && Array.isArray(c.messages)) {
                if (!c.books || typeof c.books !== 'object') c.books = {};
                chatMem.set(c.id, c);
            }
        }
    } catch (err) {
        console.warn('[总结助手] 读取聊天记录失败', err);
        warnChatDb();
    }
}

// 空聊天不保存；touch = false 时不改“最近更新时间”（只是改了世界书开关）
async function chatSave(c, { touch = true } = {}) {
    if (touch) c.updatedAt = Date.now();
    if (!c.messages.length && !c.summary) {
        if (chatMem.has(c.id)) await chatRemove(c.id);
        return;
    }
    chatMem.set(c.id, c);
    const cfg = getSettings();
    if (!cfg.chatLast || typeof cfg.chatLast !== 'object') cfg.chatLast = {};
    if (cfg.chatLast[c.presetId || '_'] !== c.id) {
        cfg.chatLast[c.presetId || '_'] = c.id;
        saveSettings();
    }
    try {
        if (!(await chatDb())) return warnChatDb();
        await chatTx('readwrite', (st) => st.put(JSON.parse(JSON.stringify(c))));
    } catch (err) {
        console.error('[总结助手] 保存聊天记录失败', err);
        toastr.error('保存聊天记录失败，详情见控制台', '总结助手');
    }
}

async function chatRemove(id) {
    chatMem.delete(id);
    try {
        await chatTx('readwrite', (st) => st.delete(id));
    } catch (err) {
        console.error('[总结助手] 删除聊天记录失败', err);
    }
}

/* ---- 聊天对象 ---- */

const chatPresetKey = () => getActivePreset()?.id || '';

function chatDefaultBooks() {
    const p = getActivePreset();
    const books = {};
    for (const n of [p?.sourceBook, p?.targetBook]) if (n) books[n] = { on: true, excluded: [] };
    return books;
}

function chatNew(prev) {
    const books = prev?.books ? JSON.parse(JSON.stringify(prev.books)) : chatDefaultBooks();
    const now = Date.now();
    return { id: newPresetId(), presetId: chatPresetKey(), title: '', createdAt: now, updatedAt: now, messages: [], books, summary: '' };
}

function chatLatestOf(presetId) {
    return [...chatMem.values()].filter((c) => c.presetId === presetId).sort((a, b) => b.updatedAt - a.updatedAt)[0] || null;
}

function chatPickInitial() {
    const key = chatPresetKey();
    const last = getSettings().chatLast?.[key || '_'];
    const c = chatMem.get(last);
    if (c && c.presetId === key) return c;
    const latest = chatLatestOf(key);
    return latest || chatNew(null);
}

function chatTitle(c) {
    if (c.title) return c.title;
    const first = c.messages.find((m) => m.role === 'user');
    const t = first ? first.content.replace(/\s+/g, ' ').trim().slice(0, 24) : '';
    return t || '新聊天';
}

/* ---- 世界书内容 ---- */

async function readChatBook(name, fresh) {
    if (!fresh && chatBookCache.has(name)) return chatBookCache.get(name);
    const entries = await readBookEntries(name, '世界书');
    chatBookCache.set(name, entries);
    return entries;
}

const chatSelectedEntries = (c, name, entries) => {
    const ex = new Set(c.books[name]?.excluded || []);
    return entries.filter((e) => !ex.has(e.uid));
};

function chatEntryText(e) {
    const keys = e.strategy?.type === 'selective' && Array.isArray(e.strategy?.keys) && e.strategy.keys.length ? `\n触发词：${e.strategy.keys.join('、')}` : '';
    const off = e.enabled === false ? ' · 已关闭' : '';
    return `===== uid=${e.uid} · ${lightLabel(e)}${off} · ${entryTitle(e)} =====${keys}\n${String(e.content ?? '').trim()}`;
}

// 把启用的书（和每本书里勾选的条目）拼成发给模型的文字
async function buildBooksBlock(c, { fresh = false, quiet = false } = {}) {
    const parts = [];
    for (const [name, cfg] of Object.entries(c.books)) {
        if (!cfg?.on) continue;
        let entries;
        try {
            entries = await readChatBook(name, fresh);
        } catch (err) {
            if (!quiet) toastr.warning(String(err?.message || err), '总结助手');
            continue;
        }
        const list = chatSelectedEntries(c, name, entries);
        parts.push(`【世界书：${name}】共 ${list.length} 条${list.length ? '\n\n' + list.map(chatEntryText).join('\n\n') : ''}`);
    }
    return parts.join('\n\n');
}

function scheduleChatTokens() {
    clearTimeout(chatTokTimer);
    chatTokTimer = setTimeout(updateChatTokens, 300);
}

async function updateChatTokens() {
    if (!chatUi || !chatCur) return;
    const seq = ++chatTokSeq;
    const c = chatCur;
    try {
        const { total, bookTok } = await chatCountTokens(c);
        if (seq !== chatTokSeq || !chatUi) return;
        const limit = Number(getSettings().chatMaxTokens);
        chatUi.info.textContent = `下次发送的上下文约 ${total} token${limit > 0 ? ` / 上限 ${limit}` : ''}（其中世界书约 ${bookTok}）`;
        chatUi.info.classList.toggle('over', limit > 0 && total > limit);
    } catch (err) {
        console.warn('[总结助手] 统计聊天 token 失败', err);
        if (chatUi) chatUi.info.textContent = '';
    }
}

/* ---- 调用模型：多轮消息（配置可传入，第 3 步的“总结 API”会用） ---- */

async function callNativeMessages(messages) {
    const gen = SillyTavern.getContext().generateRaw;
    const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const rest = messages.filter((m) => m.role !== 'system');
    try {
        const r = await gen({ prompt: rest, systemPrompt: sys });
        if (typeof r === 'string' && r.trim()) return r;
    } catch (err) {
        console.warn('[总结助手] 原生生成不接受多轮消息，改成合并文字', err);
    }
    const flat = rest.map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content}`).join('\n\n') + '\n\n助手：';
    return await callNativeRaw(flat, sys);
}

async function callMessages(messages, generationId, signal, cfg = getSettings()) {
    const th = getTH();
    const maxTok = Number.isFinite(cfg.apiMaxTokens) && cfg.apiMaxTokens > 0 ? cfg.apiMaxTokens : DEFAULTS.apiMaxTokens;
    if (cfg.apiMode === 'custom' && cfg.apiProfileId) {
        const svc = SillyTavern.getContext().ConnectionManagerRequestService;
        if (!svc?.sendRequest) throw new Error('没找到酒馆的连接配置请求服务（需要启用 Connection Manager 扩展）');
        if (!getProfiles().some((p) => p.id === cfg.apiProfileId)) throw new Error('所选的连接配置已不存在，请重新选择');
        const model = String(cfg.apiProfileModel || '').trim();
        const result = await svc.sendRequest(cfg.apiProfileId, messages, maxTok, { signal }, model ? { model } : undefined);
        return typeof result === 'string' ? result : (result?.content ?? '');
    }
    if (cfg.apiMode === 'custom') {
        if (!th) throw new Error('额外 API 需要酒馆助手，当前没检测到');
        if (!String(cfg.apiUrl || '').trim() || !String(cfg.apiModel || '').trim()) throw new Error('额外 API 还没填完整（需要地址和模型）');
    }
    if (th) {
        const config = { generation_id: generationId, should_silence: true, ordered_prompts: messages };
        if (cfg.apiMode === 'custom') {
            config.custom_api = {
                apiurl: String(cfg.apiUrl).trim(),
                key: String(cfg.apiKey || '').trim(),
                model: String(cfg.apiModel).trim(),
                source: cfg.apiSource,
                max_tokens: maxTok,
            };
        }
        const result = await th.generateRaw(config);
        return typeof result === 'string' ? result : (result?.content ?? '');
    }
    return await callNativeMessages(messages);
}

/* ---- 发送、停止、重新生成 ---- */

async function chatGenerate() {
    if (chatBusy || !chatCur) return;
    const c = chatCur;
    chatBusy = true;
    const id = `shelper_chat_${Date.now()}`;
    chatGenId = id;
    const ac = new AbortController();
    chatAbort = ac;
    renderChat('bottom');
    try {
        if (!(await chatEnsureRoom(c, ac, id))) return;
        const block = await buildBooksBlock(c, { fresh: true });
        const sys = chatSysText(block, c);
        const messages = [...(sys ? [{ role: 'system', content: sys }] : []), ...chatActiveMsgs(c).map((m) => ({ role: m.role, content: m.content }))];
        const out = String((await callMessages(messages, id, ac.signal, chatCfg())) ?? '').trim();
        if (ac.signal.aborted) return;
        if (!out) throw new Error('模型返回了空内容');
        c.messages.push({ id: newPresetId(), role: 'assistant', content: out, time: Date.now() });
        await chatSave(c);
    } catch (err) {
        if (!ac.signal.aborted) {
            console.error('[总结助手] 聊天生成失败', err);
            toastr.error(`生成失败：${err?.message || err}`, '总结助手');
        }
    } finally {
        chatBusy = false;
        chatAbort = null;
        chatBusyLabel = '';
        renderChat('bottom');
        scheduleChatTokens();
    }
}

function chatStop() {
    if (!chatAbort) return;
    chatAbort.abort();
    try {
        getTH()?.stopGenerationById?.(chatGenId);
    } catch (err) {
        console.warn('[总结助手] 停止生成失败', err);
    }
}

async function chatSend() {
    if (!chatUi || !chatCur) return;
    if (chatBusy) return chatStop();
    const text = chatUi.input.value.trim();
    if (!text) return;
    const c = chatCur;
    c.messages.push({ id: newPresetId(), role: 'user', content: text, time: Date.now() });
    chatUi.input.value = '';
    chatDrafts.delete(c.id);
    await chatSave(c);
    chatGenerate();
}

async function chatRegenerate() {
    if (chatBusy || !chatCur) return;
    const c = chatCur;
    if (c.messages.at(-1)?.role === 'assistant') c.messages.pop();
    if (!c.messages.length) return renderChat();
    await chatSave(c);
    chatGenerate();
}

/* ---- 消息操作 ---- */

function copyViaTextarea(text) {
    const ta = cEl('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0;';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
        ok = document.execCommand('copy');
    } catch (err) {
        console.warn('[总结助手] 复制失败', err);
    }
    ta.remove();
    return ok;
}

async function copyText(text) {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch (err) {
            console.warn('[总结助手] 剪贴板写入失败，改用备用方式', err);
        }
    }
    return copyViaTextarea(text);
}

const chatBusyHint = () => toastr.info('正在生成，先停止或等它完成', '总结助手');

async function chatEditMsg(m) {
    if (chatBusy) return chatBusyHint();
    const r = await openModal({
        heading: m.role === 'user' ? '编辑你的消息' : '编辑模型的回复',
        fields: [{ key: 'text', label: '内容', type: 'textarea', value: m.content, rows: 14, grow: true }],
        buttons: [
            { id: 'ok', label: '保存', primary: true },
            { id: 'cancel', label: '取消' },
        ],
        escapeId: 'cancel',
    });
    if (r.id !== 'ok') return;
    const t = r.values.text.trim();
    if (!t) return toastr.warning('内容不能为空', '总结助手');
    m.content = t;
    await chatSave(chatCur);
    renderChat();
    scheduleChatTokens();
}

async function chatDeleteMsg(m) {
    if (chatBusy) return chatBusyHint();
    const r = await openModal({
        heading: '删除这条消息？',
        buttons: [
            { id: 'del', label: '删除', primary: true },
            { id: 'cancel', label: '取消' },
        ],
        escapeId: 'cancel',
    });
    if (r.id !== 'del') return;
    chatCur.messages = chatCur.messages.filter((x) => x !== m);
    await chatSave(chatCur);
    renderChat();
    scheduleChatTokens();
}

function makeChatBubble(m, index) {
    const last = index === chatCur.messages.length - 1;
    const wrap = cEl('div', `shelper-msg ${m.role}${m.inSummary ? ' in-summary' : ''}`);
    wrap.append(cEl('div', 'shelper-msg-role', (m.role === 'user' ? '你' : '模型') + (m.inSummary ? '（已压缩进摘要，不再发给模型）' : '')), cEl('div', 'shelper-msg-text', m.content));
    if (m.role === 'assistant') {
        const pb = makeProposalBar(m);
        if (pb) wrap.appendChild(pb);
    }
    const acts = cEl('div', 'shelper-msg-acts');
    acts.append(
        cBtn('复制', async () => {
            const ok = await copyText(m.content);
            if (ok) toastr.success('已复制', '总结助手');
            else toastr.warning('复制失败，可以长按文字手动复制', '总结助手');
        }),
        cBtn('编辑', () => chatEditMsg(m)),
        cBtn('删除', () => chatDeleteMsg(m)),
    );
    if (last && !chatBusy) acts.append(cBtn(m.role === 'assistant' ? '重新生成' : '重新发送', () => chatRegenerate()));
    wrap.appendChild(acts);
    return wrap;
}

function renderChat(scroll = 'keep') {
    if (!chatUi || !chatCur) return;
    const box = chatUi.msgs;
    const top = box.scrollTop;
    box.replaceChildren();
    chatUi.title.textContent = chatTitle(chatCur);
    if (!chatCur.messages.length && !chatCur.summary && !chatBusy) {
        box.appendChild(cEl('div', 'shelper-chat-empty', '先在上方点开「世界书」，选好要让模型读的书；再把整理好的资料或想法发给模型。'));
    }
    if (chatCur.summary) box.appendChild(makeSummaryCard(chatCur));
    chatCur.messages.forEach((m, i) => box.appendChild(makeChatBubble(m, i)));
    if (chatBusy) box.appendChild(cEl('div', 'shelper-msg assistant busy', chatBusyLabel || '模型生成中…'));
    box.scrollTop = scroll === 'bottom' ? box.scrollHeight : top;
    chatUi.send.textContent = chatBusy ? '停止' : '发送';
    chatUi.send.classList.toggle('stop', chatBusy);
}

/* ---- 世界书开关 ---- */

function updateChatBooksBar() {
    if (!chatUi || !chatCur) return;
    const on = Object.entries(chatCur.books).filter(([, cfg]) => cfg?.on);
    let total = 0;
    for (const [name] of on) {
        const entries = chatBookCache.get(name);
        if (entries) total += chatSelectedEntries(chatCur, name, entries).length;
    }
    chatUi.booksText.textContent = on.length ? `世界书：已启用 ${on.length} 本` + (total ? `（共 ${total} 条）` : '') : '世界书：未启用（点开选择）';
}

async function toggleChatBook(name) {
    const c = chatCur;
    const cfg = c.books[name] || (c.books[name] = { on: false, excluded: [] });
    cfg.on = !cfg.on;
    await chatSave(c, { touch: false });
    renderChatBooks();
    updateChatBooksBar();
    scheduleChatTokens();
    if (cfg.on) {
        try {
            await readChatBook(name, true);
        } catch (err) {
            toastr.warning(String(err?.message || err), '总结助手');
        }
        if (chatCur === c) {
            renderChatBooks();
            updateChatBooksBar();
            scheduleChatTokens();
        }
    }
}

// 勾选要带上的条目；返回被排除的 uid 列表，取消返回 null
async function pickChatEntries(name) {
    let entries;
    try {
        entries = await readChatBook(name, true);
    } catch (err) {
        toastr.warning(String(err?.message || err), '总结助手');
        return null;
    }
    const ex = new Set(chatCur.books[name]?.excluded || []);
    return await new Promise((resolve) => {
        const overlay = cEl('div', 'shelper-overlay');
        shieldOverlay(overlay);
        const box = cEl('div', 'shelper-modal');
        box.appendChild(cEl('div', 'shelper-modal-title', `选择要让模型读的条目：${name}`));
        const body = cEl('div', 'shelper-modal-body');
        const summary = cEl('div', 'shelper-sel-summary');
        const rows = [];
        const update = () => {
            const n = rows.filter((r) => r.cb.checked).length;
            const chars = rows.filter((r) => r.cb.checked).reduce((s, r) => s + entryLen(r.entry), 0);
            summary.textContent = `已选 ${n} / ${rows.length} 条，约 ${chars} 字`;
        };
        const list = cEl('div', 'shelper-sel-list tall');
        for (const e of entries) {
            const r = makeSelectRow(e, !ex.has(e.uid), `${lightLabel(e)}${e.enabled === false ? ' · 已关闭' : ''} · ${entryLen(e)} 字`, update);
            rows.push(r);
            list.appendChild(r.row);
        }
        if (!entries.length) list.textContent = '（这本书里还没有条目）';
        const tools = cEl('div', 'shelper-row-grid');
        tools.append(
            makeToolBtn('全选', () => {
                rows.forEach((r) => (r.cb.checked = true));
                update();
            }),
            makeToolBtn('反选', () => {
                rows.forEach((r) => (r.cb.checked = !r.cb.checked));
                update();
            }),
            makeToolBtn('只选已启用的', () => {
                rows.forEach((r) => (r.cb.checked = r.entry.enabled !== false));
                update();
            }),
            makeToolBtn('只选已关闭的', () => {
                rows.forEach((r) => (r.cb.checked = r.entry.enabled === false));
                update();
            }),
        );
        body.append(tools, list);
        const bar = cEl('div', 'shelper-modal-buttons');
        const finish = (result) => {
            overlay.remove();
            resolve(result);
        };
        const ok = makeToolBtn('确定', () => finish(rows.filter((r) => !r.cb.checked).map((r) => r.entry.uid)));
        ok.classList.add('shelper-primary');
        bar.append(ok, makeToolBtn('取消', () => finish(null)));
        box.append(body, summary, bar);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
        update();
    });
}

function renderChatBooks() {
    if (!chatUi || !chatCur) return;
    const list = chatUi.books;
    list.replaceChildren();
    const getNames = getTHApi('getWorldbookNames');
    if (!getNames) {
        list.appendChild(cEl('div', 'shelper-sel-meta', '没检测到酒馆助手，读不到世界书'));
        return;
    }
    const filter = chatUi.filter.value.trim().toLowerCase();
    const names = getNames();
    const all = [...names, ...Object.keys(chatCur.books).filter((n) => !names.includes(n))];
    const shown = all.filter((n) => !filter || n.toLowerCase().includes(filter));
    if (!shown.length) list.appendChild(cEl('div', 'shelper-sel-meta', all.length ? '（没有匹配的世界书）' : '（酒馆里还没有世界书）'));
    for (const name of shown) {
        const cfg = chatCur.books[name];
        const on = !!cfg?.on;
        const missing = !names.includes(name);
        const row = cEl('div', 'shelper-book-row' + (on ? ' on' : ''));
        const mark = cEl('div', 'shelper-book-mark', on ? '✓' : '');
        const main = cEl('div', 'shelper-book-main');
        main.appendChild(cEl('div', 'shelper-sel-title', missing ? `${name}（已不存在）` : name));
        const entries = chatBookCache.get(name);
        if (on && entries) main.appendChild(cEl('div', 'shelper-sel-meta', `带上 ${chatSelectedEntries(chatCur, name, entries).length} / ${entries.length} 条`));
        row.append(mark, main);
        if (on && !missing) {
            row.appendChild(
                cBtn('条目', async (ev) => {
                    ev.stopPropagation();
                    const c = chatCur;
                    const ex = await pickChatEntries(name);
                    if (ex === null || chatCur !== c) return;
                    c.books[name].excluded = ex;
                    await chatSave(c, { touch: false });
                    renderChatBooks();
                    updateChatBooksBar();
                    scheduleChatTokens();
                }),
            );
        }
        row.addEventListener('click', () => toggleChatBook(name));
        list.appendChild(row);
    }
}

/* ---- 历史、新建 ---- */

async function chatSwitchTo(c) {
    if (!chatUi) return;
    if (chatCur) chatDrafts.set(chatCur.id, chatUi.input.value);
    chatCur = c;
    chatUi.input.value = chatDrafts.get(c.id) || '';
    if (c.messages.length || c.summary) {
        const cfg = getSettings();
        if (!cfg.chatLast || typeof cfg.chatLast !== 'object') cfg.chatLast = {};
        cfg.chatLast[c.presetId || '_'] = c.id;
        saveSettings();
    }
    renderChat('bottom');
    renderChatBooks();
    updateChatBooksBar();
    scheduleChatTokens();
}

async function openChatHistory() {
    if (chatBusy) return chatBusyHint();
    await chatLoadAll();
    const overlay = cEl('div', 'shelper-overlay');
    shieldOverlay(overlay);
    const box = cEl('div', 'shelper-modal');
    box.appendChild(cEl('div', 'shelper-modal-title', '聊天历史'));
    const body = cEl('div', 'shelper-modal-body');
    const allRow = cEl('label', 'shelper-modal-field shelper-modal-check');
    const allCb = cEl('input');
    allCb.type = 'checkbox';
    allRow.append(allCb, cEl('span', null, '显示所有预设的聊天（默认只显示当前预设的）'));
    const list = cEl('div', 'shelper-chat-hist');
    const close = () => overlay.remove();
    const presetName = (c) => getL2().presets.find((p) => p.id === c.presetId)?.name || (c.presetId ? '（预设已删除）' : '无预设');

    const render = () => {
        list.replaceChildren();
        const key = chatPresetKey();
        const items = [...chatMem.values()].filter((c) => allCb.checked || c.presetId === key).sort((a, b) => b.updatedAt - a.updatedAt);
        if (!items.length) list.appendChild(cEl('div', 'shelper-sel-meta', '（这里还没有保存的聊天）'));
        for (const c of items) {
            const item = cEl('div', 'shelper-card');
            item.appendChild(cEl('div', 'shelper-sel-title', chatTitle(c) + (c.id === chatCur?.id ? '（当前）' : '')));
            item.appendChild(cEl('div', 'shelper-sel-meta', `${fmtTime(c.updatedAt)} · ${c.messages.length} 条消息 · ${presetName(c)}`));
            const acts = cEl('div', 'shelper-msg-acts');
            acts.append(
                cBtn('打开', async () => {
                    close();
                    if (c.id !== chatCur?.id) await chatSwitchTo(c);
                }),
                cBtn('重命名', async () => {
                    const r = await openModal({
                        heading: '重命名聊天',
                        fields: [{ key: 'name', label: '名称（留空 = 用第一条消息做标题）', type: 'input', value: c.title || '' }],
                        buttons: [
                            { id: 'ok', label: '确定', primary: true },
                            { id: 'cancel', label: '取消' },
                        ],
                        escapeId: 'cancel',
                    });
                    if (r.id !== 'ok') return;
                    c.title = r.values.name.trim();
                    await chatSave(c, { touch: false });
                    if (chatUi && chatCur === c) chatUi.title.textContent = chatTitle(c);
                    render();
                }),
                cBtn('导出', () => downloadText(`聊天-${chatTitle(c).replace(/[\\/:*?"<>|]/g, '_')}.json`, JSON.stringify(c, null, 2))),
                cBtn('删除', async () => {
                    const r = await openModal({
                        heading: '删除这个聊天？',
                        message: `「${chatTitle(c)}」删除后无法恢复（可以先导出）。`,
                        buttons: [
                            { id: 'del', label: '删除', primary: true },
                            { id: 'cancel', label: '取消' },
                        ],
                        escapeId: 'cancel',
                    });
                    if (r.id !== 'del') return;
                    const wasCur = c.id === chatCur?.id;
                    await chatRemove(c.id);
                    const cfg = getSettings();
                    if (cfg.chatLast?.[c.presetId || '_'] === c.id) {
                        delete cfg.chatLast[c.presetId || '_'];
                        saveSettings();
                    }
                    if (wasCur) await chatSwitchTo(chatNew(c));
                    render();
                }),
            );
            item.appendChild(acts);
            list.appendChild(item);
        }
    };
    allCb.addEventListener('change', render);
    body.append(allRow, list);
    const bar = cEl('div', 'shelper-modal-buttons');
    bar.appendChild(makeToolBtn('关闭', close));
    box.append(body, bar);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    render();
}

/* ---- 窗口 ---- */

function closeChatWindow() {
    if (!chatUi) return;
    if (chatCur) chatDrafts.set(chatCur.id, chatUi.input.value);
    chatUi.overlay.remove();
    chatUi = null;
}

async function openChatWindow() {
    if (chatUi) return;
    try {
        await chatLoadAll();
        if (!chatCur || (!chatBusy && chatCur.presetId !== chatPresetKey())) chatCur = chatPickInitial();

        const overlay = cEl('div', 'shelper-chat-overlay');
        shieldOverlay(overlay);
        const win = cEl('div', 'shelper-chat');

        const head = cEl('div', 'shelper-chat-head');
        const title = cEl('div', 'shelper-chat-title');
        head.append(title, cBtn('新建', chatNewChat), cBtn('历史', openChatHistory), cBtn('关闭', closeChatWindow));

        const booksBar = cEl('div', 'shelper-chat-booksbar');
        const booksText = cEl('span');
        const arrow = cEl('span', null, '▾');
        booksBar.append(booksText, arrow);
        const booksWrap = cEl('div', 'shelper-chat-books');
        const filter = cEl('input', 'text_pole');
        filter.type = 'text';
        filter.placeholder = '搜索世界书名称';
        const booksTools = cEl('div', 'shelper-chat-bookstools');
        booksTools.append(
            filter,
            cBtn('刷新', async () => {
                chatBookCache.clear();
                renderChatBooks();
                for (const [name, cfg] of Object.entries(chatCur.books)) {
                    if (!cfg?.on) continue;
                    try {
                        await readChatBook(name, true);
                    } catch (err) {
                        toastr.warning(String(err?.message || err), '总结助手');
                    }
                }
                renderChatBooks();
                updateChatBooksBar();
                scheduleChatTokens();
            }),
        );
        const books = cEl('div', 'shelper-chat-booklist');
        booksWrap.append(booksTools, books);
        booksBar.addEventListener('click', () => {
            const open = booksWrap.classList.toggle('open');
            arrow.textContent = open ? '▴' : '▾';
        });
        filter.addEventListener('input', renderChatBooks);

        const msgs = cEl('div', 'shelper-chat-msgs');
        const info = cEl('div', 'shelper-chat-info');
        const infoRow = cEl('div', 'shelper-chat-inforow');
        infoRow.append(info, cBtn('压缩', chatManualCompress));

        const inputBox = cEl('div', 'shelper-chat-input');
        const input = cEl('textarea', 'text_pole');
        input.rows = 3;
        input.placeholder = '输入内容，点「发送」（有键盘时 Ctrl+Enter 也可发送）';
        const send = cBtn('发送', chatSend, 'primary shelper-chat-send');
        inputBox.append(input, send);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                chatSend();
            }
        });
        input.addEventListener('input', () => chatDrafts.set(chatCur.id, input.value));

        win.append(head, booksBar, booksWrap, msgs, infoRow, inputBox);
        overlay.appendChild(win);
        document.body.appendChild(overlay);
        chatUi = { overlay, title, booksText, books, filter, msgs, info, input, send };
        input.value = chatDrafts.get(chatCur.id) || '';

        renderChat('bottom');
        renderChatBooks();
        updateChatBooksBar();
        scheduleChatTokens();
        // 后台把启用的书读一遍，更新条目数与 token
        (async () => {
            const c = chatCur;
            for (const [name, cfg] of Object.entries(c.books)) {
                if (!cfg?.on) continue;
                try {
                    await readChatBook(name, true);
                } catch (err) {
                    console.warn('[总结助手] 读取世界书失败', err);
                }
            }
            if (chatUi && chatCur === c) {
                renderChatBooks();
                updateChatBooksBar();
                scheduleChatTokens();
            }
        })();
    } catch (err) {
        console.error('[总结助手] 打开聊天窗口失败', err);
        toastr.error('打开聊天窗口失败，详情见控制台', '总结助手');
    }
}

/* ---------------- 聊天窗口：世界书修改提议（v2.0.0 第 2 步） ---------------- */

const chatSysText = (block, c) =>
    [getSettings().chatSystemPrompt, getSettings().chatProposalPrompt, c?.summary ? `【此前聊天的摘要（较早的内容已压缩成它）】\n${c.summary}` : '', block]
        .map((x) => String(x || '').trim())
        .filter(Boolean)
        .join('\n\n');

// 从模型回复里找出 JSON 代码块里的条目提议。没有提议返回 null；像是提议但解析不了返回 { error }
function extractChatProposal(text) {
    const t = String(text ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '');
    const blocks = [...t.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1].trim());
    if (!blocks.length && /"content"/.test(t) && /"action"/.test(t)) {
        const a = t.indexOf('[');
        const b = t.lastIndexOf(']');
        if (a >= 0 && b > a) blocks.push(t.slice(a, b + 1));
    }
    const items = [];
    const warnings = [];
    let error = '';
    for (const s of blocks) {
        let data;
        try {
            data = JSON.parse(s);
        } catch {
            if (s.includes('"content"')) error = '代码块里的 JSON 格式有误';
            continue;
        }
        if (!Array.isArray(data)) data = Array.isArray(data?.entries) ? data.entries : Array.isArray(data?.items) ? data.items : [data];
        for (const it of data) {
            if (!it || typeof it !== 'object' || it.content == null) continue;
            const title = String(it.title ?? it.name ?? '').trim() || `未命名${items.length + 1}`;
            const content = String(it.content ?? '').trim();
            if (!content) {
                warnings.push(`「${title}」没有内容，已略过`);
                continue;
            }
            let action = /update|更新/i.test(String(it.action ?? '')) ? 'update' : 'create';
            let uid = null;
            if (action === 'update') {
                uid = Number(it.uid);
                if (!Number.isFinite(uid) || it.uid === '' || it.uid == null) {
                    warnings.push(`「${title}」要更新但没写 uid，已改为新建`);
                    action = 'create';
                    uid = null;
                }
            }
            const type = /green|selective|绿/i.test(String(it.type ?? it.light ?? '')) ? 'green' : 'blue';
            let keys = it.keys ?? it.triggers ?? [];
            if (typeof keys === 'string') keys = keys.split(/[,，、;；\n]/);
            keys = Array.isArray(keys) ? keys.map((k) => String(k).trim()).filter(Boolean) : [];
            items.push({ book: String(it.book ?? it.worldbook ?? '').trim(), action, uid, title, type, keys, content });
        }
    }
    if (items.length) return { items, warnings };
    return error ? { error } : null;
}

function setSelectOptions(sel, options, value) {
    sel.replaceChildren();
    for (const [v, l] of options) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = l;
        sel.appendChild(o);
    }
    sel.value = options.some(([v]) => v === value) ? value : options[0][0];
}

function makeProposalCard(it, index, names, getEntries, ensure, onChange) {
    const card = cEl('div', 'shelper-card');
    const head = cEl('label', 'shelper-card-head');
    const cb = cEl('input');
    cb.type = 'checkbox';
    cb.checked = true;
    head.append(cb, cEl('span', null, `第 ${index + 1} 条 · 写入这条`));

    const bookSel = mkSelect([['', '（请选择世界书）'], ...names.map((n) => [n, n])], it.book);
    const actionSel = mkSelect([['create', '新建']], 'create');
    const titleInput = cEl('input', 'text_pole');
    titleInput.type = 'text';
    titleInput.value = it.title;
    const typeSel = mkSelect(
        [
            ['blue', '蓝灯（常驻）'],
            ['green', '绿灯（关键词触发）'],
        ],
        it.type,
    );
    const keysInput = cEl('input', 'text_pole');
    keysInput.type = 'text';
    keysInput.value = it.keys.join('、');
    const keysField = mkField('触发词（用顿号或逗号分隔）', keysInput);
    const contentTa = cEl('textarea', 'text_pole');
    contentTa.rows = 8;
    contentTa.value = it.content;
    const orig = cEl('details', 'shelper-modal-field');
    const ot = cEl('div', 'shelper-card-orig');
    orig.append(cEl('summary', 'shelper-modal-label', '查看被更新条目的原内容'), ot);

    const rebuildActions = (wanted) => {
        const entries = getEntries(bookSel.value);
        setSelectOptions(actionSel, [['create', '新建'], ...entries.map((e) => [`u${e.uid}`, `更新 #${e.uid}「${entryTitle(e)}」`])], wanted);
        syncAction();
    };
    const syncAction = () => {
        const v = actionSel.value;
        const e = v.startsWith('u') ? getEntries(bookSel.value).find((x) => x.uid === Number(v.slice(1))) : null;
        orig.style.display = e ? '' : 'none';
        ot.textContent = e ? String(e.content ?? '') : '';
    };
    const syncType = () => {
        keysField.style.display = typeSel.value === 'green' ? '' : 'none';
    };
    cb.addEventListener('change', () => {
        card.classList.toggle('skipped', !cb.checked);
        onChange();
    });
    bookSel.addEventListener('change', async () => {
        await ensure(bookSel.value);
        rebuildActions('create');
        onChange();
    });
    actionSel.addEventListener('change', () => {
        syncAction();
        onChange();
    });
    typeSel.addEventListener('change', syncType);
    rebuildActions(it.action === 'update' ? `u${it.uid}` : 'create');
    syncType();

    card.append(head, mkField('世界书', bookSel), mkField('动作', actionSel), mkField('标题', titleInput), mkField('类型', typeSel), keysField, mkField('内容', contentTa), orig);
    return { card, cb, bookSel, actionSel, titleInput, typeSel, keysInput, contentTa };
}

// 审阅窗口：返回 { items, templates: { 书名: 模板 uid | null } }，放弃返回 null
async function reviewChatProposal({ res, init = {} }) {
    const names = getTHApi('getWorldbookNames')?.() ?? [];
    const onBooks = Object.entries(chatCur.books).filter(([, c]) => c?.on).map(([n]) => n);
    const entriesOf = new Map();
    const ensure = async (book) => {
        if (!book || entriesOf.has(book)) return;
        try {
            entriesOf.set(book, await readChatBook(book, true));
        } catch (err) {
            toastr.warning(String(err?.message || err), '总结助手');
            entriesOf.set(book, []);
        }
    };
    const getEntries = (book) => entriesOf.get(book) || [];
    for (const b of new Set([...res.items.map((i) => i.book), ...onBooks])) if (names.includes(b)) await ensure(b);

    const warnings = [...res.warnings];
    const items = res.items.map((it) => {
        let { book, action, uid } = it;
        if (!book && onBooks.length === 1) book = onBooks[0];
        if (book && !names.includes(book)) {
            warnings.push(`「${it.title}」指定的世界书「${book}」不存在，请在卡片里重新选择`);
            book = '';
        }
        if (action === 'update' && !getEntries(book).some((e) => e.uid === uid)) {
            if (book) warnings.push(`「${it.title}」要更新 #${uid}，但「${book}」里没有这个条目，已改为新建`);
            action = 'create';
            uid = null;
        }
        return { ...it, book, action, uid };
    });
    const unset = items.filter((i) => !i.book).length;
    if (unset) warnings.push(`有 ${unset} 条没有指定世界书，请在卡片里选择`);
    const preset = getActivePreset();

    return await new Promise((resolve) => {
        const overlay = cEl('div', 'shelper-overlay');
        shieldOverlay(overlay);
        const box = cEl('div', 'shelper-modal');
        box.appendChild(cEl('div', 'shelper-modal-title', `审阅世界书修改 · ${items.length} 条`));
        const body = cEl('div', 'shelper-modal-body');
        body.appendChild(
            cEl('div', 'shelper-modal-msg', '每张卡片都可以直接修改（包括换世界书、改成更新哪个条目）；取消勾选「写入这条」就不会写入。' + (warnings.length ? `\n\n注意：\n${warnings.map((w) => `· ${w}`).join('\n')}` : '')),
        );
        const tplChoice = new Map(Object.entries(init.templates || {}).map(([b, u]) => [b, u == null ? '' : String(u)]));
        const tplBox = cEl('div', 'shelper-modal-field');
        const cards = [];
        const renderTpl = () => {
            tplBox.replaceChildren();
            const booksWithCreate = [...new Set(cards.filter((c) => c.cb.checked && c.actionSel.value === 'create' && c.bookSel.value).map((c) => c.bookSel.value))];
            if (!booksWithCreate.length) return;
            tplBox.appendChild(cEl('div', 'shelper-modal-label', '新建条目的模板（除标题、内容、触发词、蓝绿灯外，其余设置沿用它；各书分别选）'));
            for (const book of booksWithCreate) {
                const entries = getEntries(book);
                let value = tplChoice.get(book);
                if (value === undefined) value = preset?.targetBook === book && preset.templateUid != null ? String(preset.templateUid) : '';
                if (value && !entries.some((e) => String(e.uid) === value)) value = '';
                const sel = mkSelect([['', '（不用模板，用内置默认）'], ...entries.map((e) => [String(e.uid), `${entryTitle(e)}（${lightLabel(e)}）`])], value);
                tplChoice.set(book, value);
                sel.addEventListener('change', () => tplChoice.set(book, sel.value));
                tplBox.appendChild(mkField(`「${book}」`, sel));
            }
        };
        items.forEach((it, i) => cards.push(makeProposalCard(it, i, names, getEntries, ensure, renderTpl)));
        cards.forEach((c) => body.appendChild(c.card));
        renderTpl();

        const foot = cEl('div', 'shelper-card-foot');
        const bar = cEl('div', 'shelper-modal-buttons');
        const finish = (result) => {
            overlay.remove();
            resolve(result);
        };
        const confirm = () => {
            const out = [];
            const seen = new Set();
            for (const [i, c] of cards.entries()) {
                if (!c.cb.checked) continue;
                const v = c.actionSel.value;
                const type = c.typeSel.value;
                const item = {
                    book: c.bookSel.value,
                    action: v === 'create' ? 'create' : 'update',
                    uid: v === 'create' ? null : Number(v.slice(1)),
                    title: c.titleInput.value.trim(),
                    type,
                    keys: type === 'green' ? splitKeys(c.keysInput.value) : [],
                    content: c.contentTa.value.trim(),
                };
                const n = `第 ${i + 1} 条`;
                if (!item.book) return toastr.warning(`${n}还没选世界书`, '总结助手');
                if (!item.title) return toastr.warning(`${n}没有标题`, '总结助手');
                if (!item.content) return toastr.warning(`${n}没有内容`, '总结助手');
                if (type === 'green' && !item.keys.length) return toastr.warning(`${n}是绿灯但没有触发词（可改成蓝灯，或补上触发词）`, '总结助手');
                if (item.action === 'update') {
                    const k = `${item.book}\u0000${item.uid}`;
                    if (seen.has(k)) return toastr.warning(`有两条都要更新「${item.book}」的 #${item.uid}，请改掉其中一条`, '总结助手');
                    seen.add(k);
                }
                out.push(item);
            }
            if (!out.length) return toastr.warning('没有要写入的条目（全部被取消了）', '总结助手');
            const templates = {};
            for (const book of new Set(out.filter((x) => x.action === 'create').map((x) => x.book))) {
                const v = tplChoice.get(book);
                templates[book] = v ? Number(v) : null;
            }
            finish({ items: out, templates });
        };
        const ok = makeToolBtn('确认并写入', confirm);
        ok.classList.add('shelper-primary');
        bar.append(
            ok,
            makeToolBtn('放弃', async () => {
                const r = await openModal({
                    heading: '放弃这次修改提议？',
                    message: '当前在卡片里做的修改都会丢掉（聊天里的原回复还在，可以再次审阅）。',
                    buttons: [
                        { id: 'drop', label: '放弃', primary: true },
                        { id: 'back', label: '返回继续编辑' },
                    ],
                    escapeId: 'back',
                });
                if (r.id === 'drop') finish(null);
            }),
        );
        foot.append(tplBox, bar);
        box.append(body, foot);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
    });
}

// 写入：校验并备好全部数据 → 备份涉及的每本书 → 新建 → 更新。写入阶段出错用备份自动回滚。成功返回摘要，失败返回 null
async function commitChatProposal(rv) {
    let backup = null;
    let wrote = false;
    try {
        const createEntries = getTHApi('createWorldbookEntries');
        const updateWorldbook = getTHApi('updateWorldbookWith');
        if (!createEntries || !updateWorldbook) throw new Error('没检测到酒馆助手的世界书写入接口（需要 createWorldbookEntries 和 updateWorldbookWith）');
        const preset = getActivePreset();

        // 1) 校验与备料（此阶段不写任何东西）
        const byBook = new Map();
        for (const it of rv.items) {
            if (!byBook.has(it.book)) byBook.set(it.book, []);
            byBook.get(it.book).push(it);
        }
        const startOrder = Number.isFinite(preset?.startOrder) ? preset.startOrder : 100;
        let n = 0;
        const plan = [];
        for (const [book, list] of byBook) {
            const before = await readBookEntries(book, '世界书');
            const updates = new Map(list.filter((x) => x.action === 'update').map((x) => [x.uid, x]));
            for (const uid of updates.keys()) {
                if (!before.some((e) => e.uid === uid)) throw new Error(`要更新的条目 #${uid} 在「${book}」里已不存在`);
            }
            const creates = list.filter((x) => x.action === 'create');
            let tpl = null;
            const tu = rv.templates?.[book];
            if (creates.length && tu != null) {
                tpl = before.find((e) => e.uid === tu);
                if (!tpl) throw new Error(`「${book}」的模板条目已不存在，请在审阅窗口重新选择`);
            }
            const newEntries = creates.map((it) => buildNewEntry(it, tpl, startOrder + n++));
            plan.push({ book, before, updates, creates, newEntries });
        }

        // 2) 备份写入前的状态
        backup = { id: `bk_${Date.now()}`, time: Date.now(), presetName: preset?.name || '聊天窗口', books: Object.fromEntries(plan.map((p) => [p.book, structuredClone(p.before)])) };
        addL2Backup(backup);

        // 3) 写入
        wrote = true;
        for (const p of plan) {
            if (p.newEntries.length) await createEntries(p.book, p.newEntries);
            if (p.updates.size) {
                await updateWorldbook(p.book, (entries) => entries.map((e) => (p.updates.has(e.uid) ? applyUpdate(e, p.updates.get(e.uid)) : e)));
            }
        }

        // 4) 收尾
        if (preset && n) {
            preset.startOrder = startOrder + n;
            saveSettings();
            renderL2();
        }
        for (const p of plan) chatBookCache.delete(p.book);
        const lines = plan.map((p) => {
            const parts = [];
            if (p.updates.size) parts.push(`更新 ${p.updates.size} 条`);
            if (p.newEntries.length) parts.push(`新建 ${p.newEntries.length} 条`);
            return `「${p.book}」：${parts.join('，')}`;
        });
        return { lines, books: plan.map((p) => p.book), count: rv.items.length };
    } catch (err) {
        console.error('[总结助手] 聊天提议写入失败', err);
        let note = '没有写入任何内容。';
        if (wrote && backup) {
            try {
                await restoreBackupBooks(backup);
                note = '已自动恢复到写入前的备份。';
            } catch (err2) {
                console.error('[总结助手] 自动回滚失败', err2);
                note = `自动恢复也失败了（${err2?.message || err2}）。请到设置里的备份手动恢复，或先导出备份。`;
            }
        }
        await openModal({
            heading: '写入失败',
            message: `${err?.message || err}\n\n${note}\n已回到审阅窗口，你的修改还在。`,
            buttons: [{ id: 'ok', label: '返回审阅', primary: true }],
            escapeId: 'ok',
        });
        return null;
    }
}

async function runChatProposal(m, prop) {
    if (flowActive) return toastr.info('另一个总结流程正在进行，请先完成它', '总结助手');
    const c = chatCur;
    flowActive = true;
    try {
        let res = prop;
        let init = {};
        while (true) {
            const rv = await reviewChatProposal({ res, init });
            if (!rv) return;
            const done = await commitChatProposal(rv);
            if (done) {
                m.applied = { time: Date.now(), count: done.count, books: done.books };
                await chatSave(c, { touch: false });
                await openModal({
                    heading: '已写入世界书',
                    message: done.lines.join('\n') + '\n\n写入前的状态已备份，可在设置里恢复或导出。',
                    buttons: [{ id: 'ok', label: '好的', primary: true }],
                    escapeId: 'ok',
                });
                break;
            }
            res = { items: rv.items, warnings: [] };
            init = { templates: rv.templates };
        }
    } catch (err) {
        console.error('[总结助手] 审阅提议出错', err);
        toastr.error('审阅提议出错，详情见控制台', '总结助手');
    } finally {
        flowActive = false;
        if (chatUi && chatCur === c) {
            renderChat();
            renderChatBooks();
            updateChatBooksBar();
            scheduleChatTokens();
            for (const [name, cfg] of Object.entries(c.books)) {
                if (cfg?.on && !chatBookCache.has(name)) {
                    readChatBook(name, true)
                        .then(() => {
                            if (chatUi && chatCur === c) {
                                renderChatBooks();
                                updateChatBooksBar();
                                scheduleChatTokens();
                            }
                        })
                        .catch((err) => console.warn('[总结助手] 写入后刷新世界书失败', err));
                }
            }
        }
        refreshStatus();
    }
}

function chatOpenProposal(m) {
    if (chatBusy) return chatBusyHint();
    const prop = extractChatProposal(m.content);
    if (!prop || prop.error) return toastr.warning('这条回复里没有可用的提议', '总结助手');
    return runChatProposal(m, prop);
}

function makeProposalBar(m) {
    const prop = extractChatProposal(m.content);
    if (!prop) return null;
    const bar = cEl('div', 'shelper-prop');
    if (prop.error) {
        bar.appendChild(cEl('div', 'shelper-sel-meta', `这条回复里好像有世界书修改提议，但没能解析（${prop.error}）。可以点「编辑」修正 JSON 后再试。`));
        return bar;
    }
    const books = [...new Set(prop.items.map((i) => i.book).filter(Boolean))];
    bar.appendChild(cEl('div', 'shelper-prop-title', `世界书修改提议：${prop.items.length} 条` + (books.length ? `（${books.join('、')}）` : '')));
    if (m.applied) bar.appendChild(cEl('div', 'shelper-sel-meta', `已于 ${fmtTime(m.applied.time)} 写入`));
    bar.appendChild(cBtn(m.applied ? '再次审阅' : '审阅并写入', () => chatOpenProposal(m), 'primary'));
    return bar;
}

/* ---------------- 聊天窗口：上下文上限、摘要压缩、带摘要新建（v2.0.0 第 3 步） ---------------- */

const CHAT_SUM_DEFAULTS = Object.freeze({ mode: 'same', profileId: '', profileModel: '', url: '', key: '', source: 'openai', model: '', maxTokens: 4096 });

// 聊天窗口用的 API（v2.1.1）；follow = 跟随一级总结
function getChatApi() {
    const s = getSettings();
    if (!s.chatApi || typeof s.chatApi !== 'object') s.chatApi = {};
    return fillApiCfg(s.chatApi);
}

function chatCfg() {
    return apiCfgRuntime(getChatApi(), '聊天用的 API ');
}

// 摘要用的 API 设置：same 同聊天 | current 当前连接 | profile 连接配置 | manual 手动填写
function getChatSum() {
    const s = getSettings();
    if (!s.chatSum || typeof s.chatSum !== 'object') s.chatSum = {};
    for (const k of Object.keys(CHAT_SUM_DEFAULTS)) {
        if (!Object.hasOwn(s.chatSum, k)) s.chatSum[k] = CHAT_SUM_DEFAULTS[k];
    }
    return s.chatSum;
}

// 转成 callMessages 能用的配置
function chatSumCfg() {
    const u = getChatSum();
    const maxTokens = Number.isFinite(u.maxTokens) && u.maxTokens > 0 ? u.maxTokens : CHAT_SUM_DEFAULTS.maxTokens;
    if (u.mode === 'current') return { apiMode: 'current', apiMaxTokens: maxTokens };
    if (u.mode === 'profile') {
        if (!u.profileId) throw new Error('摘要用的 API 选了「连接配置」，但还没选具体的配置（在设置里的「聊天窗口」栏选）');
        return { apiMode: 'custom', apiProfileId: u.profileId, apiProfileModel: u.profileModel, apiMaxTokens: maxTokens };
    }
    if (u.mode === 'manual') {
        return { apiMode: 'custom', apiProfileId: '', apiUrl: u.url, apiKey: u.key, apiSource: u.source, apiModel: u.model, apiMaxTokens: maxTokens };
    }
    return chatCfg();
}

const chatActiveMsgs = (c) => c.messages.filter((m) => !m.inSummary);

// 上下文 token：系统提示词 + 摘要 + 世界书 + 未被压缩的聊天
async function chatCountTokens(c) {
    const count = SillyTavern.getContext().getTokenCountAsync;
    const block = await buildBooksBlock(c, { quiet: true });
    const sysP = chatSysText('', c);
    const total = await count([sysP, block, ...chatActiveMsgs(c).map((m) => m.content)].filter(Boolean).join('\n'));
    const bookTok = block ? await count(block) : 0;
    return { total, bookTok };
}

// 可以被压缩的较早消息（保留最近几条，且保留部分从 user 消息开头）
function chatCompressRange(c) {
    const keep = Math.max(0, Math.floor(Number(getSettings().chatKeepLast)) || 0);
    const act = chatActiveMsgs(c);
    let cut = act.length - keep;
    if (keep > 0) while (cut > 0 && act[cut]?.role !== 'user') cut--;
    return cut > 0 ? act.slice(0, cut) : [];
}

// 生成摘要（把此前的摘要一起合并）；用户点停止返回 null，失败抛错
async function chatSummarize(c, msgs, ac, id) {
    const transcript = msgs.map((m) => `${m.role === 'user' ? '用户' : '模型'}：${m.content}`).join('\n\n');
    const user = (c.summary ? `【此前的摘要，需要合并进新摘要】\n${c.summary}\n\n` : '') + `【需要摘要的聊天】\n${transcript}`;
    const out = String((await callMessages([{ role: 'system', content: String(getSettings().chatSumPrompt || DEFAULT_CHAT_SUM_PROMPT) }, { role: 'user', content: user }], id, ac.signal, chatSumCfg())) ?? '').trim();
    if (ac.signal.aborted) return null;
    if (!out) throw new Error('模型返回了空内容');
    return out;
}

// 生成 → 弹出可编辑的摘要 → 采用 / 重新生成 / 跳过 / 取消。返回 { status: 'ok', text } | { status: 'skip' } | { status: 'cancel' }
async function chatMakeSummary(c, msgs, { heading, allowSkip, ac, id }) {
    let text = null;
    while (true) {
        if (text === null) {
            try {
                text = await chatSummarize(c, msgs, ac, id);
            } catch (err) {
                console.error('[总结助手] 生成摘要失败', err);
                const r = await openModal({
                    heading: '生成摘要失败',
                    message: String(err?.message || err),
                    buttons: [{ id: 'retry', label: '重试', primary: true }, ...(allowSkip ? [{ id: 'skip', label: '跳过压缩，直接发送' }] : []), { id: 'cancel', label: '取消' }],
                    escapeId: 'cancel',
                });
                if (r.id === 'retry') continue;
                return { status: r.id === 'skip' ? 'skip' : 'cancel' };
            }
            if (text === null) return { status: 'cancel' };
        }
        const r = await openModal({
            heading,
            message: '可以直接修改摘要。采用后，被压缩的消息不再发给模型（聊天里仍保留，可以撤销压缩）。',
            fields: [{ key: 'text', label: '摘要', type: 'textarea', value: text, rows: 14, grow: true }],
            buttons: [{ id: 'ok', label: '采用', primary: true }, { id: 'regen', label: '重新生成' }, ...(allowSkip ? [{ id: 'skip', label: '跳过压缩，直接发送' }] : []), { id: 'cancel', label: '取消' }],
            escapeId: 'cancel',
        });
        if (r.id === 'ok') {
            const t = r.values.text.trim();
            if (!t) {
                toastr.warning('摘要不能是空的', '总结助手');
                text = '';
                continue;
            }
            return { status: 'ok', text: t };
        }
        if (r.id === 'regen') {
            text = null;
            continue;
        }
        return { status: r.id === 'skip' ? 'skip' : 'cancel' };
    }
}

// 压缩 msgs：摘要写入聊天，被压缩的消息打上标记（不删除）
async function chatRunCompress(c, msgs, opts) {
    const r = await chatMakeSummary(c, msgs, opts);
    if (r.status === 'ok') {
        c.summary = r.text;
        for (const m of msgs) m.inSummary = true;
        await chatSave(c, { touch: false });
        toastr.success(`已压缩 ${msgs.length} 条消息`, '总结助手');
    }
    return r;
}

// 在忙碌状态下执行（界面显示“生成中”、可点停止）
async function withChatBusy(label, fn) {
    if (chatBusy) return null;
    chatBusy = true;
    chatBusyLabel = label;
    chatGenId = `shelper_chat_${Date.now()}`;
    const ac = new AbortController();
    chatAbort = ac;
    renderChat();
    try {
        return await fn(ac, chatGenId);
    } catch (err) {
        console.error('[总结助手] 聊天操作失败', err);
        toastr.error(`操作失败：${err?.message || err}`, '总结助手');
        return null;
    } finally {
        chatBusy = false;
        chatAbort = null;
        chatBusyLabel = '';
        renderChat('bottom');
        scheduleChatTokens();
    }
}

// 发送前检查：超过上限就压缩。返回 false 表示用户取消，不要发送
async function chatEnsureRoom(c, ac, id) {
    const s = getSettings();
    const limit = Number(s.chatMaxTokens);
    if (!(limit > 0)) return true;
    const { total, bookTok } = await chatCountTokens(c);
    if (total <= limit) return true;
    const head = `上下文约 ${total} token，超过上限 ${limit}（其中世界书约 ${bookTok}）`;
    const range = chatCompressRange(c);
    if (!range.length) {
        toastr.warning(`${head}，但可压缩的聊天不够。可以减少世界书条目、调大上限，或减少「至少保留」的条数`, '总结助手');
        return true;
    }
    if (!s.chatAutoCompress) {
        toastr.warning(`${head}，可以点下方的「压缩」手动压缩`, '总结助手');
        return true;
    }
    chatBusyLabel = '正在压缩较早的聊天…';
    renderChat('bottom');
    const r = await chatRunCompress(c, range, { heading: `压缩较早的聊天 · ${head}`, allowSkip: true, ac, id });
    chatBusyLabel = '';
    if (r.status === 'ok') {
        const after = await chatCountTokens(c);
        if (after.total > limit) toastr.warning(`压缩后仍约 ${after.total} token，超过上限 ${limit}，主要是世界书占的（约 ${after.bookTok}）`, '总结助手');
    }
    return r.status !== 'cancel';
}

async function chatManualCompress() {
    if (chatBusy) return chatBusyHint();
    const c = chatCur;
    const range = chatCompressRange(c);
    if (!range.length) {
        const keep = Math.max(0, Math.floor(Number(getSettings().chatKeepLast)) || 0);
        return toastr.info(`没有可压缩的较早聊天（至少保留最近 ${keep} 条，可在设置里调）`, '总结助手');
    }
    await withChatBusy('正在压缩较早的聊天…', (ac, id) => chatRunCompress(c, range, { heading: '压缩较早的聊天', allowSkip: false, ac, id }));
}

// 新建聊天时带摘要：把这场聊天（含已有摘要）整理成摘要。返回摘要文字，取消返回 null
async function chatSummarizeWhole(old) {
    const msgs = chatActiveMsgs(old);
    if (!msgs.length) return old.summary || '';
    const r = await withChatBusy('正在整理这场聊天的摘要…', (ac, id) => chatMakeSummary(old, msgs, { heading: '带到新聊天的摘要', allowSkip: false, ac, id }));
    return r && r.status === 'ok' ? r.text : null;
}

async function chatNewChat() {
    if (chatBusy) return chatBusyHint();
    const old = chatCur;
    if (!old.messages.length && !old.summary) return toastr.info('当前已经是新聊天', '总结助手');
    const r = await openModal({
        heading: '新建聊天',
        message: '旧聊天会自动保存，可以在「历史」里找回。',
        buttons: [
            { id: 'blank', label: '新建空白聊天', primary: true },
            { id: 'carry', label: '带着摘要新建（把这场聊天整理成摘要带过去）' },
            { id: 'cancel', label: '取消' },
        ],
        escapeId: 'cancel',
    });
    if (r.id === 'cancel' || chatBusy || chatCur !== old) return;
    let summary = '';
    if (r.id === 'carry') {
        const text = await chatSummarizeWhole(old);
        if (text === null) return;
        summary = text;
    }
    const next = chatNew(old);
    next.summary = summary;
    await chatSwitchTo(next);
    toastr.success(summary ? '已新建聊天，摘要已带过去（在聊天顶部可以查看和修改）' : '旧聊天已保存，可以在「历史」里找回', '总结助手');
}

function makeSummaryCard(c) {
    const d = cEl('details', 'shelper-sumcard');
    const n = c.messages.filter((m) => m.inSummary).length;
    d.appendChild(cEl('summary', null, `聊天摘要（${c.summary.length} 字${n ? `，已压缩 ${n} 条消息` : ''}）`));
    d.appendChild(cEl('div', 'shelper-msg-text', c.summary));
    const acts = cEl('div', 'shelper-msg-acts');
    acts.append(
        cBtn('编辑', async () => {
            if (chatBusy) return chatBusyHint();
            const r = await openModal({
                heading: '编辑摘要',
                fields: [{ key: 'text', label: '摘要', type: 'textarea', value: c.summary, rows: 14, grow: true }],
                buttons: [{ id: 'ok', label: '保存', primary: true }, { id: 'cancel', label: '取消' }],
                escapeId: 'cancel',
            });
            if (r.id !== 'ok') return;
            const t = r.values.text.trim();
            if (!t) return toastr.warning('摘要不能是空的（要去掉摘要请点「撤销」）', '总结助手');
            c.summary = t;
            await chatSave(c, { touch: false });
            renderChat();
            scheduleChatTokens();
        }),
        cBtn(n ? '撤销压缩' : '删除摘要', async () => {
            if (chatBusy) return chatBusyHint();
            const r = await openModal({
                heading: n ? '撤销压缩？' : '删除摘要？',
                message: n ? `摘要会被删除，被压缩的 ${n} 条消息重新发给模型。` : '摘要会被删除。',
                buttons: [{ id: 'ok', label: n ? '撤销' : '删除', primary: true }, { id: 'cancel', label: '取消' }],
                escapeId: 'cancel',
            });
            if (r.id !== 'ok') return;
            c.summary = '';
            for (const m of c.messages) delete m.inSummary;
            await chatSave(c, { touch: false });
            renderChat();
            scheduleChatTokens();
        }),
    );
    d.appendChild(acts);
    return d;
}

function addChatMenuEntry() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu || document.getElementById('shelper_chat_menu')) return;
    const item = cEl('div', 'list-group-item flex-container flexGap5');
    item.id = 'shelper_chat_menu';
    item.append(cEl('div', 'fa-solid fa-comments extensionsMenuExtensionButton'), cEl('span', null, '总结助手聊天'));
    item.addEventListener('click', () => openChatWindow());
    menu.appendChild(item);
}

jQuery(() => {
    try {
        buildPanel();
        addChatMenuEntry();
        const { eventSource, event_types } = SillyTavern.getContext();
        eventSource.on(event_types.MESSAGE_RECEIVED, () => {
            setTimeout(maybePrompt, 300);
            setTimeout(checkL2Trigger, 800);
        });
        eventSource.on(event_types.CHAT_CHANGED, () => {
            refreshStatus();
            setTimeout(onChatChanged, 500);
            setTimeout(checkL2Trigger, 1500);
        });
        console.log('[总结助手] 已加载');
        setTimeout(refreshStatus, 3000);
        setTimeout(onChatChanged, 3000);
        setTimeout(checkL2Trigger, 3500);
    } catch (err) {
        console.error('[总结助手] 加载失败', err);
    }
});
