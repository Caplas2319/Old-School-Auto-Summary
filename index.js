// 总结助手 v0.6.0
// 达到阈值提醒 → 生成总结（优先酒馆助手 generateRaw）→ 可编辑弹窗 → 确认后写入世界书（复制模板条目）→ 隐藏已总结楼层

const MODULE = 'summary_helper';
const SKIP_FLOORS = 10; // “跳过本轮”后，再过多少层才重新提醒

const DEFAULT_PROMPT =
    '请把以下对话整理成剧情总结：用第三人称、过去时，按时间顺序记录关键事件、人物关系与情绪变化、已确定的设定与约定、尚未解决的线索。保持客观简洁，人名与称呼与原文一致。';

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
});

const API_SOURCES = ['openai', 'claude', 'openrouter', 'makersuite', 'vertexai', 'azure_openai', 'custom', 'deepseek', 'xai'];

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

function saveSettings() {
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
            `需要调用 ${chunks.length} 次 API、写入 ${chunks.length} 条世界书条目。\\n` +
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
            `未总结的可见楼层 ${floors} 层，约 ${tokens} token（触发值 ${s.tokenThreshold}）；已总结 ${meta.summarizedUpTo} 层` +
                (meta.draft ? '；有未完成的草稿' : '') +
                `；酒馆助手：${getTH() ? '已检测到' : '未检测到（用原生生成）'}` +
                `；目标世界书：${s.worldbookName || '未选择'}` +
                `；生成用：${s.apiMode === 'custom' ? (s.apiProfileId ? '连接配置' + (s.apiProfileModel ? `（模型 ${s.apiProfileModel}）` : '') : '额外 API') : '当前连接'}`,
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
          <b>总结助手</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <label class="checkbox_label">
            <input type="checkbox" id="shelper_enabled">
            <span>启用</span>
          </label>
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

jQuery(() => {
    try {
        buildPanel();
        const { eventSource, event_types } = SillyTavern.getContext();
        eventSource.on(event_types.MESSAGE_RECEIVED, () => setTimeout(maybePrompt, 300));
        eventSource.on(event_types.CHAT_CHANGED, () => refreshStatus());
        console.log('[总结助手] 已加载');
        setTimeout(refreshStatus, 3000);
    } catch (err) {
        console.error('[总结助手] 加载失败', err);
    }
});
