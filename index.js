// 프롬프트 랩 — 실리태번판 연결층
// 랩 본체는 마리나라판과 같은 코드를 쓰고, 마리나라 서버 요청(/api/prompts, /api/chats …)을
// 여기서 실리태번 채팅 완성 프리셋·현재 채팅으로 바꿔서 대답해요.
import { getContext } from '../../../extensions.js';
import { oai_settings, openai_settings, openai_setting_names, promptManager, settingsToUpdate } from '../../../openai.js';
import { getRequestHeaders, saveSettingsDebounced, eventSource, event_types } from '../../../../script.js';
import { power_user } from '../../../power-user.js';
import { user_avatar } from '../../../personas.js';

const DATA_FILE = 'kkangtong-promptlab.json';
const GLOBAL_ORDER_ID = 100001;
const PARAM_MAP = { temperature: 'temperature', topP: 'top_p', topK: 'top_k', minP: 'min_p', maxTokens: 'openai_max_tokens', frequencyPenalty: 'frequency_penalty', presencePenalty: 'presence_penalty', reasoningEffort: 'reasoning_effort', verbosity: 'verbosity', assistantPrefill: 'assistant_prefill' };

const ctx = () => getContext();
const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));
const httpErr = (status, error) => Object.assign(new Error(error), { status, body: { error } });
const nowIso = () => new Date().toISOString();

/* ───────── 프리셋(채팅 완성) ───────── */
const alias = new Map(); // 이름을 바꾼 프리셋: 예전 id(이름) → 새 이름
const realName = (id) => {
    let n = String(id ?? '');
    for (let i = 0; i < 5 && alias.has(n); i++) n = alias.get(n);
    return n;
};
const activeName = () => oai_settings.preset_settings_openai || '';
const hasPreset = (name) => Object.prototype.hasOwnProperty.call(openai_setting_names, name) && !!openai_settings[openai_setting_names[name]];
function presetNames() {
    return Object.keys(openai_setting_names).filter((n) => hasPreset(n));
}
/** 프리셋의 지금 모습. 지금 쓰는 프리셋이면 화면에 올라와 있는 값(oai_settings)이 진짜예요. */
function presetObj(name) {
    if (!hasPreset(name)) throw httpErr(404, '프리셋을 찾을 수 없어요');
    const stored = openai_settings[openai_setting_names[name]];
    if (name !== activeName()) return stored;
    const live = clone(stored);
    live.prompts = oai_settings.prompts;
    live.prompt_order = oai_settings.prompt_order;
    for (const k of Object.values(PARAM_MAP)) {
        const e = settingsToUpdate[k];
        if (e && oai_settings[e[1]] !== undefined) live[k] = oai_settings[e[1]];
    }
    return live;
}
function orderEntry(p, create = false) {
    if (!Array.isArray(p.prompt_order)) p.prompt_order = [];
    let e = p.prompt_order.find((x) => Number(x?.character_id) === GLOBAL_ORDER_ID);
    if (!e && !create) e = p.prompt_order[0];
    if (!e && create) {
        e = { character_id: GLOBAL_ORDER_ID, order: [] };
        p.prompt_order.push(e);
    }
    if (e && !Array.isArray(e.order)) e.order = [];
    return e;
}
function sectionsOf(p) {
    const prompts = Array.isArray(p.prompts) ? p.prompts : [];
    const order = orderEntry(p)?.order || [];
    const out = [];
    for (const o of order) {
        const pr = prompts.find((x) => x?.identifier === o.identifier);
        if (!pr) continue;
        out.push({
            id: pr.identifier,
            identifier: pr.identifier,
            name: pr.name || pr.identifier,
            role: pr.role || 'system',
            enabled: o.enabled !== false,
            isMarker: !!pr.marker,
            content: String(pr.content ?? ''),
            injectionPosition: pr.injection_position ?? 0,
            injectionDepth: pr.injection_position === 1 ? (pr.injection_depth ?? 4) : '',
        });
    }
    return out;
}
function paramsOf(p) {
    const r = {};
    for (const [mk, pk] of Object.entries(PARAM_MAP)) if (p[pk] !== undefined && p[pk] !== null && p[pk] !== '') r[mk] = p[pk];
    return r;
}

/* 고친 프리셋 저장: 파일은 바로바로가 아니라 잠깐 모았다가 한 번에(되돌리기처럼 여러 칸을 한꺼번에 고칠 때) */
const dirty = new Set();
let flushTimer = null;
let flushing = Promise.resolve();
function markDirty(name) {
    dirty.add(name);
    clearTimeout(flushTimer);
    flushTimer = setTimeout(() => { flushing = flushPresets(); }, 400);
}
async function flushPresets() {
    const names = [...dirty];
    dirty.clear();
    for (const name of names) {
        if (!hasPreset(name)) continue;
        const body = clone(openai_settings[openai_setting_names[name]]);
        const res = await fetch('/api/presets/save', { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ apiId: 'openai', name, preset: body }) });
        if (!res.ok) {
            console.warn('[프롬프트 랩] preset save failed', name, res.status);
            try { toastr.error(`프리셋 「${name}」 파일 저장에 실패했어요 (HTTP ${res.status}).`, '🧪 프롬프트 랩'); } catch { /* */ }
        }
    }
}
/** 프리셋 하나를 고쳐요: 저장된 프리셋 + (지금 쓰는 프리셋이면) 화면 설정까지 같이. */
function editPreset(name, fn) {
    if (!hasPreset(name)) throw httpErr(404, '프리셋을 찾을 수 없어요');
    const stored = openai_settings[openai_setting_names[name]];
    const isActive = name === activeName();
    if (isActive) {
        // 화면 쪽 프롬프트 목록이 진짜라서, 그걸 고친 뒤 저장본에 그대로 옮겨요
        const live = { prompts: oai_settings.prompts, prompt_order: oai_settings.prompt_order };
        const params = {};
        const r = fn(live, params);
        oai_settings.prompts = live.prompts;
        oai_settings.prompt_order = live.prompt_order;
        stored.prompts = clone(live.prompts);
        stored.prompt_order = clone(live.prompt_order);
        for (const [pk, v] of Object.entries(params)) {
            stored[pk] = v;
            const e = settingsToUpdate[pk];
            if (e) {
                oai_settings[e[1]] = v;
                if (e[0]) try { $(e[0]).val(v).trigger('input'); } catch { /* */ }
            }
        }
        renderPM();
        saveSettingsDebounced();
        markDirty(name);
        return r;
    }
    const params = {};
    const r = fn(stored, params);
    Object.assign(stored, params);
    markDirty(name);
    return r;
}
/* 되돌리기처럼 여러 칸을 한꺼번에 고칠 때 실리 프롬프트 매니저를 칸마다 다시 그리지 않고 한 번만 그려요 */
let pmTimer = null;
function renderPM() {
    clearTimeout(pmTimer);
    pmTimer = setTimeout(() => { try { promptManager?.render?.(false); } catch { /* */ } }, 120);
}
function addPresetOption(name, body) {
    openai_settings.push(body);
    openai_setting_names[name] = openai_settings.length - 1;
    try {
        const opt = document.createElement('option');
        opt.value = String(openai_settings.length - 1);
        opt.innerText = name;
        $('#settings_preset_openai').append(opt);
    } catch { /* */ }
}
function removePresetOption(name) {
    const idx = openai_setting_names[name];
    try { $(`#settings_preset_openai option[value="${idx}"]`).remove(); } catch { /* */ }
    delete openai_setting_names[name];
}
function uniqueName(base) {
    let n = base, i = 2;
    while (hasPreset(n)) n = `${base} ${i++}`;
    return n;
}
async function savePresetFile(name, body) {
    const res = await fetch('/api/presets/save', { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ apiId: 'openai', name, preset: body }) });
    if (!res.ok) throw httpErr(res.status, '프리셋 파일을 저장하지 못했어요');
}
async function deletePresetFile(name) {
    const res = await fetch('/api/presets/delete', { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ apiId: 'openai', name }) });
    if (!res.ok) throw httpErr(res.status, '프리셋 파일을 지우지 못했어요');
}
/** 실리태번에서 지금 쓰는 프리셋 바꾸기 (프리셋 고르는 칸을 바꾼 것과 같아요) */
async function selectPreset(name) {
    if (!hasPreset(name) || name === activeName()) return;
    await flushing;
    const sel = $('#settings_preset_openai');
    sel.val(String(openai_setting_names[name])).trigger('change');
    for (let i = 0; i < 40 && activeName() !== name; i++) await new Promise((r) => setTimeout(r, 100));
}

/* ───────── 채팅·메시지 ───────── */
const chatId = () => {
    try { return ctx().getCurrentChatId() || null; } catch { return null; }
};
function hashStr(s) {
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 16777619);
        h2 = Math.imul(h2 ^ c, 1540483477);
    }
    return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}
function toIso(d) {
    if (!d) return null;
    if (d instanceof Date) return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(d)) {
        const t0 = Date.parse(d);
        if (Number.isFinite(t0)) return new Date(t0).toISOString();
    }
    try {
        const m = ctx().timestampToMoment(d);
        if (m?.isValid?.()) return m.toDate().toISOString();
    } catch { /* */ }
    const t = Date.parse(d);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
const keyTime = (v) => (v instanceof Date ? (Number.isFinite(v.getTime()) ? v.toISOString() : '') : String(v ?? ''));
/** 실리 메시지엔 id가 없어서, 처음 만들어진 시각(첫 스와이프 시각)으로 id를 만들고
 *  그 id를 메시지(와 리롤마다)의 extra에 적어 둬요. 이어쓰기로 시각이 바뀌어도 id가 그대로 남아요. */
const ID_KEY = 'kpl_id';
function stampedId(m) {
    if (!m || typeof m !== 'object') return null;
    const own = m.extra?.[ID_KEY];
    if (typeof own === 'string' && own) return own;
    if (Array.isArray(m.swipe_info)) for (const w of m.swipe_info) if (typeof w?.extra?.[ID_KEY] === 'string' && w.extra[ID_KEY]) return w.extra[ID_KEY];
    return null;
}
function stampId(m, id) {
    try {
        if (!m.extra || typeof m.extra !== 'object') m.extra = {};
        m.extra[ID_KEY] = id;
        if (Array.isArray(m.swipe_info)) for (const w of m.swipe_info) {
            if (!w || typeof w !== 'object') continue;
            if (!w.extra || typeof w.extra !== 'object') w.extra = {};
            w.extra[ID_KEY] = id;
        }
    } catch { /* */ }
}
function messageIds(chat) {
    const seen = new Map();
    const taken = new Set();
    return chat.map((m) => {
        const has = stampedId(m);
        if (has && !taken.has(has)) {
            taken.add(has);
            if (m?.extra?.[ID_KEY] !== has) stampId(m, has);
            return has;
        }
        const first = keyTime(m?.swipe_info?.[0]?.send_date || m?.send_date);
        const key = `${m?.is_user ? 'u' : 'a'}|${first}|${m?.is_user ? '' : keyTime(m?.swipe_info?.[0]?.gen_started || m?.gen_started)}`;
        let n = (seen.get(key) || 0) + 1;
        let id = 'm' + hashStr(key) + (n > 1 ? `_${n}` : '');
        while (taken.has(id)) id = 'm' + hashStr(key) + `_${++n}`;
        seen.set(key, n);
        taken.add(id);
        // 답변 생성 중(아직 글이 안 나온 칸)엔 적지 않아요
        if (m && !m.is_user && !m.is_system && String(m.mes ?? '').trim()) stampId(m, id);
        return id;
    });
}
/* 긴 채팅에서 같은 목록을 잇달아 여러 번 만들지 않게 잠깐 들고 있어요(채팅이 바뀌면 바로 버려요) */
let rowsCache = null;
const dropRows = () => { rowsCache = null; };
/* id 목록만 잠깐 들고 있고, 행(row)은 필요한 메시지만 만들어요 — 긴 채팅에서 최근 몇 개만 볼 때 전체를 만들지 않게 */
function chatIds(cid) {
    const c = ctx();
    if (!cid || cid !== chatId()) throw httpErr(423, '실리에서 지금 열려 있는 채팅만 읽을 수 있어요');
    const chat = Array.isArray(c.chat) ? c.chat : [];
    const last = chat[chat.length - 1];
    const sig = `${cid}|${chat.length}|${last?.swipe_id}|${last?.swipes?.length}|${String(last?.mes ?? '').length}`;
    if (rowsCache && rowsCache.chat === chat && rowsCache.sig === sig && Date.now() - rowsCache.at < 800) return { chat, ids: rowsCache.ids };
    const ids = messageIds(chat);
    rowsCache = { chat, sig, ids, at: Date.now() };
    return { chat, ids };
}
/* 실리 번역(채팅 번역 확장)이 붙인 번역본. 지금 보이는 리롤은 메시지에, 다른 리롤은 swipe_info에 있어요.
 *  원문(mes·swipes)은 그대로 두고 화면에 보일 글만 따로 넘겨요 — 랩은 원문으로 답변을 알아보니까요 */
function shownOf(m, i) {
    if (!m || m.is_user || m.is_system) return '';
    const active = (Number(m.swipe_id) || 0) === i || !Array.isArray(m.swipes);
    const t = active ? m.extra?.display_text : m.swipe_info?.[i]?.extra?.display_text;
    return typeof t === 'string' && t.trim() ? t : '';
}
/* 최근 메시지들의 번역 상태 — 번역이 새로 붙거나 빠졌는지 랩이 가볍게 확인해요 (번역이 끝나도 실리는 알려 주지 않아서) */
function trSig() {
    try {
        const chat = ctx().chat || [];
        let sig = `${chatId()}|${chat.length}`;
        for (let i = Math.max(0, chat.length - 30); i < chat.length; i++) {
            const m = chat[i];
            if (!m || m.is_user || m.is_system) continue;
            sig += `|${i}:${m.swipe_id || 0}:${hashStr(String(m.extra?.display_text || ''))}`;
            if (Array.isArray(m.swipe_info)) for (const w of m.swipe_info) sig += `,${hashStr(String(w?.extra?.display_text || ''))}`;
        }
        return sig;
    } catch { return ''; }
}
function rowAt(chat, ids, i) {
    const m = chat[i];
    return {
        id: ids[i],
        index: i,
        // 첫 인사말(생성 안 한 캐릭터 메시지)은 답변 기록에서 빼요
        role: m.is_user ? 'user' : m.is_system ? 'system' : (i === 0 && !m.gen_started && !m.swipe_info?.some?.((w) => w?.gen_started)) ? 'greeting' : 'assistant',
        content: String(m.mes ?? ''),
        shown: shownOf(m, Number(m.swipe_id) || 0),
        activeSwipeIndex: Number(m.swipe_id) || 0,
        swipeCount: Array.isArray(m.swipes) ? m.swipes.length : 1,
        createdAt: toIso(m.send_date) || nowIso(),
        name: m.name,
        extra: {},
    };
}
function rowsOf(cid, limit = 0) {
    const { chat, ids } = chatIds(cid);
    const out = [];
    for (let i = limit ? Math.max(0, chat.length - limit) : 0; i < chat.length; i++) out.push(rowAt(chat, ids, i));
    return out;
}
function findRow(cid, mid) {
    const { chat, ids } = chatIds(cid);
    const i = ids.lastIndexOf(mid);
    if (i < 0) throw httpErr(404, '메시지를 찾을 수 없어요');
    return rowAt(chat, ids, i);
}
function chatObj(cid) {
    if (!cid || cid !== chatId()) throw httpErr(423, '실리에서 지금 열려 있는 채팅만 읽을 수 있어요');
    const c = ctx();
    const ids = [];
    if (c.groupId) {
        const g = (c.groups || []).find((x) => x.id === c.groupId);
        for (const av of g?.members || []) {
            const i = c.characters.findIndex((x) => x.avatar === av);
            if (i >= 0) ids.push(String(i));
        }
    } else if (c.characterId !== undefined && c.characterId !== null) ids.push(String(c.characterId));
    return {
        id: cid,
        name: cid,
        mode: 'conversation',
        promptPresetId: activeName() || null,
        connectionId: 'st',
        characterIds: ids,
        personaId: 'me',
        metadata: {},
    };
}

/* ───────── 랩이 하는 마리나라 요청 → 실리태번 ───────── */
async function route(method, path, body, signal) {
    if (method !== 'GET') dropRows();
    const p = path.split('?')[0];
    const q = new URLSearchParams(path.split('?')[1] || '');
    let m;

    // 프리셋 목록·읽기
    if (p === '/api/prompts' && method === 'GET') {
        return presetNames().map((n) => ({ id: n, name: n, isDefault: false, updatedAt: null }));
    }
    if ((m = p.match(/^\/api\/prompts\/([^/]+)\/full$/)) && method === 'GET') {
        const name = realName(decodeURIComponent(m[1]));
        const o = presetObj(name);
        const secs = sectionsOf(o);
        return { preset: { id: name, name, sectionOrder: JSON.stringify(secs.map((s) => s.id)), parameters: JSON.stringify(paramsOf(o)), defaultChoices: '{}', wrapFormat: '' }, sections: secs, groups: [], choiceBlocks: [] };
    }
    if ((m = p.match(/^\/api\/prompts\/([^/]+)\/export$/)) && method === 'GET') {
        await flushing;
        return clone(presetObj(realName(decodeURIComponent(m[1]))));
    }
    // 블록(프롬프트) 고치기
    if ((m = p.match(/^\/api\/prompts\/([^/]+)\/sections\/reorder$/)) && method === 'PUT') {
        const name = realName(decodeURIComponent(m[1]));
        const ids = Array.isArray(body?.sectionIds) ? body.sectionIds : [];
        editPreset(name, (o) => {
            const e = orderEntry(o, true);
            const by = new Map(e.order.map((x) => [x.identifier, x]));
            const next = ids.filter((id) => by.has(id)).map((id) => by.get(id));
            for (const x of e.order) if (!next.includes(x)) next.push(x);
            e.order = next;
        });
        return { ok: true };
    }
    if ((m = p.match(/^\/api\/prompts\/([^/]+)\/sections$/)) && method === 'POST') {
        const name = realName(decodeURIComponent(m[1]));
        let ident = String(body?.identifier || `kpl_${Date.now().toString(36)}`);
        return editPreset(name, (o) => {
            if (!Array.isArray(o.prompts)) o.prompts = [];
            while (o.prompts.some((x) => x?.identifier === ident)) ident += '_';
            o.prompts.push({ identifier: ident, name: String(body?.name || '새 토글'), role: body?.role || 'system', content: String(body?.content ?? ''), system_prompt: false, marker: !!body?.isMarker, injection_position: 0, injection_depth: 4, forbid_overrides: false });
            const e = orderEntry(o, true);
            e.order.push({ identifier: ident, enabled: body?.enabled !== false });
            return { id: ident, identifier: ident };
        });
    }
    if ((m = p.match(/^\/api\/prompts\/([^/]+)\/sections\/([^/]+)$/))) {
        const name = realName(decodeURIComponent(m[1]));
        const sid = decodeURIComponent(m[2]);
        if (method === 'PATCH') {
            editPreset(name, (o) => {
                const pr = (o.prompts || []).find((x) => x?.identifier === sid);
                if (!pr) throw httpErr(404, '토글을 찾을 수 없어요');
                if (body?.content !== undefined) pr.content = String(body.content);
                if (body?.name !== undefined) pr.name = String(body.name);
                if (body?.role !== undefined) pr.role = body.role;
                if (body?.enabled !== undefined) {
                    const e = orderEntry(o, true);
                    let it = e.order.find((x) => x.identifier === sid);
                    if (!it) e.order.push((it = { identifier: sid, enabled: true }));
                    it.enabled = !!body.enabled;
                }
            });
            return { ok: true };
        }
        if (method === 'DELETE') {
            editPreset(name, (o) => {
                for (const e of o.prompt_order || []) if (Array.isArray(e?.order)) e.order = e.order.filter((x) => x.identifier !== sid);
                const pr = (o.prompts || []).find((x) => x?.identifier === sid);
                // 실리 기본 프롬프트(메인·캐릭터 설명 같은 자리)는 목록에서만 빼고 지우진 않아요
                if (pr && !pr.system_prompt && !pr.marker) o.prompts = o.prompts.filter((x) => x !== pr);
            });
            return { ok: true };
        }
    }
    if ((m = p.match(/^\/api\/prompts\/([^/]+)\/groups\/([^/]+)$/))) return { ok: true }; // 실리엔 그룹이 없어요
    if ((m = p.match(/^\/api\/prompts\/([^/]+)\/duplicate$/)) && method === 'POST') {
        const name = realName(decodeURIComponent(m[1]));
        await flushing;
        const copy = clone(presetObj(name));
        const nn = uniqueName(`${name} (랩 복사)`);
        await savePresetFile(nn, copy);
        addPresetOption(nn, copy);
        return { id: nn, name: nn, preset: { id: nn } };
    }
    if ((m = p.match(/^\/api\/prompts\/([^/]+)$/))) {
        const name = realName(decodeURIComponent(m[1]));
        if (method === 'GET') return { id: name, name };
        if (method === 'PATCH') {
            if (body?.parameters && typeof body.parameters === 'object') {
                editPreset(name, (_o, params) => {
                    for (const [mk, v] of Object.entries(body.parameters)) if (PARAM_MAP[mk]) params[PARAM_MAP[mk]] = v;
                });
            }
            if (body?.name && String(body.name) !== name) {
                const nn = uniqueName(String(body.name).trim() || name);
                await flushing;
                const obj = clone(presetObj(name));
                await savePresetFile(nn, obj);
                addPresetOption(nn, obj);
                if (name !== activeName()) {
                    await deletePresetFile(name).catch(() => {});
                    removePresetOption(name);
                }
                alias.set(name, nn);
                return { id: nn, name: nn };
            }
            return { id: name, name };
        }
        if (method === 'DELETE') {
            if (name === activeName()) throw httpErr(400, '실리에서 지금 쓰는 프리셋은 지울 수 없어요');
            await flushing;
            await deletePresetFile(name);
            removePresetOption(name);
            return { ok: true };
        }
    }

    // 채팅
    if ((m = p.match(/^\/api\/chats\/([^/]+)\/messages\/([^/]+)\/swipes\/(\d+)$/)) && method === 'DELETE') {
        const cid = decodeURIComponent(m[1]);
        const r = findRow(cid, decodeURIComponent(m[2]));
        const i = Number(m[3]);
        const msg = ctx().chat[r.index];
        if (!Array.isArray(msg.swipes) || msg.swipes.length < 2) {
            await ctx().deleteMessage(r.index);
        } else {
            await ctx().deleteMessage(r.index, i);
        }
        return { ok: true };
    }
    if ((m = p.match(/^\/api\/chats\/([^/]+)\/messages\/([^/]+)\/swipes$/)) && method === 'GET') {
        const r = findRow(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
        const msg = ctx().chat[r.index];
        const sw = Array.isArray(msg.swipes) && msg.swipes.length ? msg.swipes : [msg.mes];
        return sw.map((t, i) => ({ id: `${r.id}:${i}`, index: i, content: String(t ?? ''), shown: shownOf(msg, i), createdAt: toIso(msg.swipe_info?.[i]?.send_date) || r.createdAt }));
    }
    if ((m = p.match(/^\/api\/chats\/([^/]+)\/messages\/([^/]+)$/))) {
        const r = findRow(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
        if (method === 'DELETE') {
            await ctx().deleteMessage(r.index);
            return { ok: true };
        }
        return r;
    }
    if ((m = p.match(/^\/api\/chats\/([^/]+)\/messages$/)) && method === 'GET') {
        return rowsOf(decodeURIComponent(m[1]), Number(q.get('limit')) || 0);
    }
    if ((m = p.match(/^\/api\/chats\/([^/]+)$/))) {
        const cid = decodeURIComponent(m[1]);
        if (method === 'GET') return chatObj(cid);
        if (method === 'PATCH') {
            if (body?.promptPresetId) await selectPreset(realName(body.promptPresetId));
            return chatObj(cid);
        }
    }

    // 캐릭터·페르소나
    if ((m = p.match(/^\/api\/characters\/personas\/([^/]+)$/))) {
        const c = ctx();
        const desc = power_user.persona_description || power_user.persona_descriptions?.[user_avatar]?.description || '';
        return { id: 'me', name: c.name1 || '', description: desc };
    }
    if ((m = p.match(/^\/api\/characters\/([^/]+)$/))) {
        const c = ctx();
        const ch = c.characters?.[Number(decodeURIComponent(m[1]))];
        if (!ch) throw httpErr(404, '캐릭터를 찾을 수 없어요');
        try { if (ch.shallow) await c.unshallowCharacter?.(Number(decodeURIComponent(m[1]))); } catch { /* */ }
        const d = ch.data || {};
        return { id: m[1], name: ch.name, data: { name: ch.name, description: d.description ?? ch.description ?? '', personality: d.personality ?? ch.personality ?? '', scenario: d.scenario ?? ch.scenario ?? '', mes_example: d.mes_example ?? ch.mes_example ?? '', system_prompt: d.system_prompt ?? '', post_history_instructions: d.post_history_instructions ?? '' } };
    }

    // 연결: 실리는 지금 연결 하나로 봐요
    if (p === '/api/connections' && method === 'GET') {
        let model = '';
        try { model = oai_settings[`${oai_settings.chat_completion_source}_model`] || oai_settings.custom_model || ''; } catch { /* */ }
        return [{ id: 'st', name: model || '실리 연결', model, provider: oai_settings.chat_completion_source || 'openai', isDefault: true, promptPresetId: activeName() }];
    }
    if ((m = p.match(/^\/api\/connections\/([^/]+)$/)) && method === 'PATCH') {
        if (body?.promptPresetId) await selectPreset(realName(body.promptPresetId));
        return { ok: true };
    }

    // AI 부르기(평가·분석)
    if (p === '/api/generate/raw' && method === 'POST') {
        const c = ctx();
        if (c.mainApi && c.mainApi !== 'openai') throw httpErr(400, '분석은 실리 API를 채팅 완성(Chat Completion)으로 둔 상태에서만 돼요');
        const max = Number(body?.parameters?.maxTokens) || 1400;
        const run = c.generateRaw({ prompt: body?.messages || [], responseLength: max, trimNames: false });
        let off = null;
        const stop = new Promise((_, rej) => {
            if (!signal) return;
            off = () => { try { c.stopGeneration(); } catch { /* */ } rej(new DOMException('cancelled', 'AbortError')); };
            if (signal.aborted) off(); else signal.addEventListener('abort', off, { once: true });
        });
        try {
            const content = await Promise.race([run, stop]);
            return { content: String(content ?? '') };
        } finally {
            if (off) signal.removeEventListener('abort', off);
        }
    }
    if (p === '/api/generate/abort' && method === 'POST') {
        try { ctx().stopGeneration(); } catch { /* */ }
        return { ok: true };
    }
    throw httpErr(404, `실리판에선 없는 기능이에요 (${method} ${p})`);
}

async function fakeFetch(input, init = {}) {
    const path = String(typeof input === 'string' ? input : input?.url || '');
    const method = String(init.method || 'GET').toUpperCase();
    let body;
    try { body = init.body ? JSON.parse(init.body) : undefined; } catch { body = undefined; }
    try {
        const data = await route(method, path, body, init.signal);
        return new Response(data === undefined ? '' : JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    } catch (err) {
        if (err?.name === 'AbortError') throw err;
        const status = err?.status || 500;
        if (status >= 500) console.warn('[프롬프트 랩]', method, path, err);
        return new Response(JSON.stringify({ error: String(err?.message || err) }), { status, headers: { 'content-type': 'application/json' } });
    }
}

/* ───────── 기록 저장: 실리 서버의 user/files 에 파일 하나 ───────── */
const utf8ToB64 = (s) => {
    const bytes = new TextEncoder().encode(s);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
};
const storage = {
    async get() {
        const res = await fetch(`/user/files/${DATA_FILE}?_=${Date.now()}`, { cache: 'no-store', headers: getRequestHeaders() });
        if (res.status === 404) return { settings: null, z: '' };
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const t = await res.text();
        if (!t.trim()) return { settings: null, z: '' };
        return JSON.parse(t);
    },
    async patch(body) {
        const res = await fetch('/api/files/upload', { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ name: DATA_FILE, data: utf8ToB64(JSON.stringify(body)) }) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
};

/* ───────── 실리 이벤트 → 랩 ───────── */
const hooks = { onStart: null, onEnd: null, onSwiped: null, onDeleted: null, onEdited: null, onChat: null, onPreset: null };
let genChat = null;
function wireEvents() {
    eventSource.on(event_types.GENERATION_STARTED, (type, _opts, dryRun) => {
        if (dryRun || type === 'quiet' || type === 'impersonate') return;
        // 텍스트 완성 등 채팅 완성이 아닐 땐 랩 프리셋(채팅 완성)과 상관없는 답변이라 기록하지 않아요
        try { if (ctx().mainApi && ctx().mainApi !== 'openai') return; } catch { /* */ }
        genChat = chatId();
        if (genChat) hooks.onStart?.(genChat, type);
    });
    const ended = () => {
        dropRows();
        const c = genChat || chatId();
        genChat = null;
        if (c) hooks.onEnd?.(c);
    };
    eventSource.on(event_types.GENERATION_ENDED, ended);
    eventSource.on(event_types.GENERATION_STOPPED, () => { if (genChat) ended(); });
    eventSource.on(event_types.MESSAGE_SWIPED, () => { dropRows(); hooks.onSwiped?.(chatId()); });
    eventSource.on(event_types.MESSAGE_DELETED, () => { dropRows(); hooks.onDeleted?.(chatId()); });
    // 실리에서 리롤(스와이프) 하나만 지운 경우
    if (event_types.MESSAGE_SWIPE_DELETED) eventSource.on(event_types.MESSAGE_SWIPE_DELETED, () => { dropRows(); hooks.onDeleted?.(chatId()); });
    // 실리에서 답변을 고치거나(편집) 이어쓰기 한 경우
    eventSource.on(event_types.MESSAGE_EDITED, (id) => { dropRows(); hooks.onEdited?.(chatId(), Number(id)); });
    eventSource.on(event_types.CHAT_CHANGED, () => { dropRows(); hooks.onChat?.(chatId()); });
    eventSource.on(event_types.OAI_PRESET_CHANGED_AFTER, () => hooks.onPreset?.());
}

/* 새 답변·리롤·멈추기 */
function isBusy() {
    try { return !!document.querySelector('#mes_stop:not([style*="none"])') && $('#mes_stop').is(':visible'); } catch { return false; }
}
async function reroll() {
    const c = ctx();
    const chat = c.chat || [];
    const last = chat[chat.length - 1];
    if (!last || last.is_user || last.is_system) return '마지막 메시지가 캐릭터 답변일 때만 리롤할 수 있어요.';
    const n = Array.isArray(last.swipes) ? last.swipes.length : 1;
    await c.swipe.to(null, 'right', { forceSwipeId: n, message: last });
    return null;
}
function newReply() {
    const box = document.getElementById('send_textarea');
    const send = document.getElementById('send_but');
    if (!box || !send) return '실리 채팅 화면이 안 보여요.';
    if (String(box.value || '').trim()) return '실리 입력창에 쓰던 글이 있어요. 그 글이 대신 보내지지 않게, 입력창을 비운 뒤 다시 눌러 주세요.';
    send.click();
    return null;
}
function stopGen() {
    try { ctx().stopGeneration(); return true; } catch { return false; }
}

const stHost = {
    fetch: fakeFetch,
    storage,
    hooks,
    wireEvents,
    chatId,
    reroll,
    newReply,
    stopGen,
    isBusy,
    trSig,
    onCleanup() { /* 실리 확장은 따로 정리하지 않아요 */ },
};


const marinara = stHost;
(() => {
  // src/mr.js
  var LOG = "[프롬프트 랩]";
  var MR = () => globalThis.__kplMarinara || null;
  var escHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  var UNSAFE = /* @__PURE__ */ new Set(["POST", "PUT", "PATCH", "DELETE"]);
  async function apiRaw(path, { method = "GET", body, headers = {}, signal } = {}) {
    const h = new Headers(headers);
    if (UNSAFE.has(method)) {
      globalThis.__kplSelfWriteAt = Date.now();
      h.set("x-marinara-csrf", "1");
      if (body !== void 0 && !h.has("Content-Type")) h.set("Content-Type", "application/json");
    }
    const f = MR()?.fetch || globalThis.fetch.bind(globalThis);
    /* 읽기 요청은 20초 넘게 답이 없으면 끊어요 — 멈춘 요청 하나가 그 채팅 기록을 계속 붙잡고 있지 않게 */
    let tmo = null, ctl = null;
    if (!signal && method === "GET") {
      ctl = new AbortController();
      signal = ctl.signal;
      tmo = setTimeout(() => ctl.abort(), 2e4);
    }
    let res;
    try {
      res = await f(path, { method, headers: h, body: body === void 0 ? void 0 : JSON.stringify(body), credentials: "same-origin", signal, cache: method === "GET" ? "no-store" : void 0 });
    } catch (err) {
      if (ctl?.signal.aborted) {
        const e = new Error(`응답 없음 20초 (${path.split("?")[0]})`);
        e.status = 0;
        throw e;
      }
      throw err;
    } finally {
      if (tmo) clearTimeout(tmo);
    }
    /* 실리 서버 시계와 이 기기 시계 차이 — 답변 시각을 이 기기 시각으로 맞춰 비교해요 */
    try {
      const d = Date.parse(res.headers.get("date") || "");
      if (d) {
        const off = d - Date.now();
        clockSkew = Math.abs(off) < 2500 ? 0 : off;
      }
    } catch {
    }
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.clone().json();
        if (j?.error) msg += ` · ${j.error}`;
      } catch {
      }
      const err = new Error(`${msg} (${path.split("?")[0]})`);
      err.status = res.status;
      throw err;
    }
    return res;
  }
  var clockSkew = 0;
  var serverTime = (iso) => {
    const t = Date.parse(iso || "");
    return t ? t - clockSkew : 0;
  };
  /* 기록이 왜 안 됐는지 최근 것만 남겨요(⚙️ → 기록 진단) */
  var diagLog = [];
  function diag(msg) {
    diagLog.push({ at: Date.now(), msg: String(msg).slice(0, 160) });
    if (diagLog.length > 20) diagLog.shift();
  }
  async function api(path, opts) {
    const res = await apiRaw(path, opts);
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  async function getSwipes(chatId, messageId) {
    const r = await api(`/api/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/swipes`);
    return Array.isArray(r) ? r : [];
  }
  var connCache = null;
  async function connections(force = false) {
    if (connCache && !force) return connCache;
    try {
      const rows = await api("/api/connections");
      connCache = (Array.isArray(rows) ? rows : []).filter((c) => c?.id && c.provider !== "decision" && c.provider !== "image_generation" && c.provider !== "image");
    } catch (err) {
      console.warn(LOG, err);
      connCache = [];
    }
    return connCache;
  }
  var ACTIVE_KEY = "marinara-active-chat-id";
  function activeChatId() {
    try {
      return globalThis.__kplMarinara?.chatId?.() || null;
    } catch {
      return null;
    }
  }
  var extensionSettings = {};
  var saveTimer = null;
  var saving = Promise.resolve();
  var LOCAL_KEY = "kkangtong_promptlab_settings_backup";
  var IDB_NAME = "kkangtong_promptlab";
  var IDB_STORE = "kv";
  /* 실리 서버를 제대로 읽기 전에는 거기에 덮어쓰지 않아요(빈 기록으로 덮어써서 초기화되던 문제) */
  var hostReady = false;
  var dirty = false;
  var lastJson = null;
  var lastWeight = 0;
  var rescueInfo = null;
  var hostRetry = null;
  /* 실리 서버도 못 읽고 백업도 없이 시작한 상태: 진짜 기록을 확인할 때까지 아무 데도 저장하지 않아요 */
  var blind = false;
  var patchWarnAt = 0;
  /* 실리 확장 저장소는 확장 하나당 1,000,000바이트까지만 받아요. 넘으면 저장 자체가 거절돼요 */
  var HOST_LIMIT = 4e7;
  var hostBytes = 0;
  var hostOver = false;
  var utf8Len = (t) => {
    try {
      return new TextEncoder().encode(t).length;
    } catch {
      return String(t).length * 3;
    }
  };
  /* 기록을 gzip으로 눌러서(글이라 보통 1/3 아래로 줄어요) base64 글자로 올려요 */
  async function packZ(json) {
    if (typeof CompressionStream !== "function") return null;
    const buf = new Uint8Array(await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 32768) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 32768));
    return btoa(bin);
  }
  async function unpackZ(b64) {
    const bin = atob(b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return await new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  }
  var onAdopt = () => {
  };
  var revOf = (s) => Number(s?._rev) || 0;
  var weightOf = (s) => {
    if (!s || typeof s !== "object") return 0;
    let n = Array.isArray(s.samples) ? s.samples.length : 0;
    for (const r of Object.values(s.presets || {})) n += Array.isArray(r?.versions) ? r.versions.length : 0;
    return n;
  };
  var countOf = (s) => ({ v: Object.values(s?.presets || {}).reduce((n, r) => n + (Array.isArray(r?.versions) ? r.versions.length : 0), 0), r: Array.isArray(s?.samples) ? s.samples.length : 0 });
  function idbOpen() {
    return new Promise((res) => {
      try {
        const rq = indexedDB.open(IDB_NAME, 1);
        rq.onupgradeneeded = () => {
          try {
            rq.result.createObjectStore(IDB_STORE);
          } catch {
          }
        };
        rq.onsuccess = () => res(rq.result);
        rq.onerror = () => res(null);
        rq.onblocked = () => res(null);
      } catch {
        res(null);
      }
    });
  }
  async function idbGet(key) {
    const db = await idbOpen();
    if (!db) return null;
    return new Promise((res) => {
      try {
        const rq = db.transaction(IDB_STORE, "readonly").objectStore(IDB_STORE).get(key);
        rq.onsuccess = () => {
          res(rq.result ?? null);
          db.close();
        };
        rq.onerror = () => {
          res(null);
          db.close();
        };
      } catch {
        res(null);
      }
    });
  }
  async function idbSet(key, val) {
    const db = await idbOpen();
    if (!db) return false;
    return new Promise((res) => {
      try {
        const tx = db.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).put(val, key);
        tx.oncomplete = () => {
          res(true);
          db.close();
        };
        tx.onerror = tx.onabort = () => {
          res(false);
          db.close();
        };
      } catch {
        res(false);
      }
    });
  }
  var parseObj = (t) => {
    try {
      const o = typeof t === "string" ? JSON.parse(t) : t;
      return o && typeof o === "object" && !Array.isArray(o) ? o : null;
    } catch {
      return null;
    }
  };
  async function readHost(tries = 3) {
    const st = MR()?.storage;
    if (!st?.get) return { ok: true, settings: null, packed: true };
    for (let i = 0; i < tries; i++) {
      try {
        const r = await st.get();
        let s = null;
        if (typeof r?.z === "string" && r.z) {
          try {
            s = parseObj(await unpackZ(r.z));
          } catch (err) {
            console.warn(LOG, "unpack failed", err);
          }
        }
        return { ok: true, settings: s || parseObj(r?.settings), packed: !!s };
      } catch (err) {
        console.warn(LOG, "storage get failed", err);
        if (i < tries - 1) await sleep(500 * (i + 1));
      }
    }
    return { ok: false, settings: null };
  }
  /* 셋 중 가장 최근에 저장된 것. 예전 버전 기록(_rev 없음)끼리는 실리 서버 → 내용 많은 쪽 순 */
  function pickBest(list) {
    let best = null;
    for (const c of list) {
      if (!c) continue;
      if (!best) {
        best = c;
        continue;
      }
      const d = revOf(c) - revOf(best);
      if (d > 0 || d === 0 && !weightOf(best) && weightOf(c)) best = c;
    }
    return best;
  }
  async function loadSettings(module) {
    const host = await readHost();
    let local = null;
    try {
      local = parseObj(localStorage.getItem(LOCAL_KEY));
    } catch {
      local = null;
    }
    const deep = parseObj(await idbGet("settings").catch(() => null));
    const resc = parseObj(await idbGet("rescue").catch(() => null));
    if (resc?.data) rescueInfo = { at: resc.at || 0, w: resc.w || 0, v: resc.v || 0, r: resc.r || 0 };
    const stored = pickBest([host.settings, local, deep]);
    extensionSettings[module] = stored || void 0;
    hostReady = host.ok;
    blind = !host.ok && !stored;
    lastWeight = weightOf(stored);
    try {
      lastJson = stored ? JSON.stringify(stored) : null;
    } catch {
      lastJson = null;
    }
    /* 실리 서버가 비었거나 백업보다 옛것이면 백업 내용을 다시 올려 둬요 */
    if (stored && host.ok && (stored !== host.settings || !host.packed)) {
      dirty = true;
      saveSettingsDebounced();
    }
    if (!host.ok) retryHost(module, revOf(stored));
    return extensionSettings[module];
  }
  function retryHost(module, baseRev, wait = 4e3) {
    clearTimeout(hostRetry);
    hostRetry = setTimeout(async () => {
      const host = await readHost(1);
      if (!host.ok) return retryHost(module, baseRev, Math.min(wait * 1.5, 3e4));
      const mem = extensionSettings[module];
      const hs = host.settings;
      const newer = hs && (revOf(hs) > baseRev || weightOf(hs) > weightOf(mem));
      blind = false;
      hostReady = true;
      if (newer && (!dirty || weightOf(hs) >= weightOf(mem))) {
        extensionSettings[module] = hs;
        lastWeight = weightOf(hs);
        try {
          lastJson = JSON.stringify(hs);
        } catch {
        }
        dirty = false;
        try {
          onAdopt();
        } catch {
        }
        return;
      }
      if (newer && weightOf(hs) > lastWeight) {
        /* 덮어쓰게 되는 쪽 내용은 '줄기 전 기록'으로 남길 수 있게 기준으로 잡아 둬요 */
        lastWeight = weightOf(hs);
        try {
          lastJson = JSON.stringify(hs);
        } catch {
        }
      }
      if (extensionSettings[module]) saveSettingsDebounced();
    }, wait);
  }
  var settingsModule = "promptlab";
  function setSettingsModule(m) {
    settingsModule = m;
  }
  function setAdoptHandler(fn) {
    onAdopt = fn;
  }
  /* 실리가 답변을 만드는 중엔 저장(큰 기록 직렬화·압축)을 미뤄요 — 폰에서 스트리밍·토글이 멎지 않게 */
  function hostGenerating() {
    try {
      if (document.body?.dataset?.generating === "true") return true;
      const st = document.getElementById("mes_stop");
      return !!st && st.style.display !== "none" && getComputedStyle(st).display !== "none";
    } catch {
      return false;
    }
  }
  function saveSettingsDebounced() {
    dirty = true;
    clearTimeout(saveTimer);
    const tick = () => {
      if (hostGenerating()) {
        saveTimer = setTimeout(tick, 1500);
        return;
      }
      saveTimer = null;
      saving = writeSettings();
    };
    saveTimer = setTimeout(tick, 1500);
  }
  /* 기록이 한 번에 절반 넘게 줄면, 줄기 직전 내용을 따로 남겨 둬요(⚙️에서 되돌릴 수 있게) */
  function keepRescue(w) {
    if (!lastJson || lastWeight < 5 || w > lastWeight * 0.5) return;
    if (rescueInfo && lastWeight < rescueInfo.w * 0.5 && Date.now() - rescueInfo.at < 14 * 864e5) return;
    const c = countOf(parseObj(lastJson));
    const pack = { at: Date.now(), w: lastWeight, v: c.v, r: c.r, data: lastJson };
    rescueInfo = { at: pack.at, w: pack.w, v: c.v, r: c.r };
    idbSet("rescue", JSON.stringify(pack)).catch(() => false);
  }
  function stamp() {
    const s = extensionSettings[settingsModule];
    if (!s || blind) return null;
    s._rev = Math.max(Date.now(), revOf(s) + 1);
    let json = null;
    try {
      json = JSON.stringify(s);
    } catch {
      return null;
    }
    const w = weightOf(s);
    keepRescue(w);
    lastJson = json;
    lastWeight = w;
    dirty = false;
    try {
      /* 큰 기록은 localStorage에 쓰는 것만으로 화면이 멎어요. 그땐 IndexedDB 백업만 써요 */
      if (json.length > 4e5) throw new Error("big");
      localStorage.setItem(LOCAL_KEY, json);
    } catch {
      /* 용량이 모자라 못 쓴 경우: 옛 백업이 최신인 척하지 않게 지워요(IndexedDB 백업이 대신해요) */
      try {
        localStorage.removeItem(LOCAL_KEY);
      } catch {
      }
    }
    return { s, json };
  }
  function warnHost(msg) {
    if (Date.now() - patchWarnAt < 6e4) return;
    patchWarnAt = Date.now();
    try {
      toastr.warning(msg, "🧪 프롬프트 랩", { timeOut: 6e3 });
    } catch {
    }
  }
  async function pushOut(pack) {
    if (!pack) return;
    idbSet("settings", pack.json).catch(() => false);
    if (!hostReady || !MR()?.storage?.patch) return;
    let body = null;
    try {
      const z = await packZ(pack.json);
      if (z) body = { settings: null, z };
    } catch (err) {
      console.warn(LOG, "pack failed", err);
    }
    if (!body) body = { settings: pack.s, z: "" };
    let size = 0;
    try {
      size = utf8Len(JSON.stringify(body));
    } catch {
      return;
    }
    hostBytes = size;
    hostOver = size > HOST_LIMIT;
    if (hostOver) {
      warnHost(`기록이 ${Math.round(size / 1024)}KB로 너무 커서 실리 서버에 올리지 않았어요. 지금은 이 기기에만 저장돼요. ⚙️ → 안 쓰는 버전 기록을 지우면 다시 올라가요.`);
      return;
    }
    try {
      await MR().storage.patch(body);
    } catch (err) {
      console.warn(LOG, "storage patch failed", err);
      warnHost(`실리 서버에 저장하지 못했어요: ${String(err?.message || err).slice(0, 80)}. 기록은 이 기기 백업에 남아 있어요.`);
    }
  }
  var pushChain = Promise.resolve();
  function queuePush(pack) {
    pushChain = pushChain.then(() => pushOut(pack)).catch(() => {
    });
    return pushChain;
  }
  async function writeSettings() {
    await queuePush(stamp());
  }
  var getHostUse = () => ({ bytes: hostBytes, over: hostOver });
  async function flushSettings() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      saving = writeSettings();
    }
    await saving;
  }
  /* 앱을 끄거나 화면이 가려질 때: 기기 백업은 그 자리에서 바로 쓰고, 실리 서버는 보내 놓기만 해요 */
  function flushNow() {
    if (!saveTimer && !dirty) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    saving = queuePush(stamp());
  }
  var getRescueInfo = () => rescueInfo;
  async function applyRescue() {
    const resc = parseObj(await idbGet("rescue").catch(() => null));
    const data = parseObj(resc?.data);
    if (!data) return false;
    const cur2 = extensionSettings[settingsModule];
    /* 되돌리기 직전 내용과 자리를 맞바꿔서, 잘못 눌렀으면 한 번 더 눌러 돌아올 수 있어요 */
    let curJson = null;
    try {
      curJson = cur2 ? JSON.stringify(cur2) : null;
    } catch {
    }
    data._rev = Math.max(Date.now(), revOf(cur2) + 1);
    extensionSettings[settingsModule] = data;
    lastJson = null;
    lastWeight = weightOf(data);
    if (curJson) {
      const c = countOf(cur2);
      const pack = { at: Date.now(), w: weightOf(cur2), v: c.v, r: c.r, data: curJson };
      rescueInfo = { at: pack.at, w: pack.w, v: c.v, r: c.r };
      await idbSet("rescue", JSON.stringify(pack)).catch(() => false);
    }
    saving = writeSettings();
    await saving;
    return true;
  }
  function hostTheme() {
    try {
      const fg = getComputedStyle(document.body).getPropertyValue("--SmartThemeBodyColor").trim();
      const mm = fg.match(/rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)/i);
      if (mm) {
        const lum = (0.2126 * +mm[1] + 0.7152 * +mm[2] + 0.0722 * +mm[3]) / 255;
        return lum > 0.5 ? "dark" : "light";
      }
    } catch {
    }
    const bg = getComputedStyle(document.documentElement).getPropertyValue("--background").trim();
    const m = bg.match(/^#([0-9a-f]{6})$/i);
    if (m) {
      const n = parseInt(m[1], 16);
      const lum = (0.2126 * (n >> 16) + 0.7152 * (n >> 8 & 255) + 0.0722 * (n & 255)) / 255;
      return lum > 0.55 ? "light" : "dark";
    }
    return "dark";
  }
  var themeOf = () => hostTheme();
  function setThemeResolver(fn) {
    themeOf = fn;
  }
  function toastRoot() {
    let el = document.getElementById("kpl-toasts");
    if (!el) {
      el = document.createElement("div");
      el.id = "kpl-toasts";
      document.body.appendChild(el);
    }
    el.dataset.theme = themeOf();
    return el;
  }
  function toast(kind, msg, title, opts = {}) {
    const root = toastRoot();
    const el = document.createElement("div");
    el.className = `kpl-toast ${kind}`;
    const body = opts.escapeHtml === false ? String(msg ?? "") : escHtml(msg);
    el.innerHTML = `${title ? `<b>${escHtml(title)}</b>` : ""}<div>${body}</div>`;
    el.addEventListener("click", () => {
      el.remove();
      try {
        opts.onClick?.();
      } catch (err) {
        console.error(LOG, err);
      }
    });
    root.appendChild(el);
    while (root.children.length > 4) root.firstChild.remove();
    setTimeout(() => {
      el.classList.add("out");
      setTimeout(() => el.remove(), 300);
    }, Number(opts.timeOut) || (kind === "error" ? 7e3 : 4e3));
  }
  var toastr = {
    info: (m, t, o) => toast("info", m, t, o),
    success: (m, t, o) => toast("success", m, t, o),
    warning: (m, t, o) => toast("warning", m, t, o),
    error: (m, t, o) => toast("error", m, t, o)
  };
  var POPUP_RESULT = { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null };
  var POPUP_TYPE = { TEXT: 1, CONFIRM: 2, INPUT: 3 };
  var Popup = class {
    constructor(html, type = POPUP_TYPE.TEXT, inputValue = "", opts = {}) {
      this.html = html;
      this.type = type;
      this.inputValue = inputValue ?? "";
      this.opts = opts || {};
      this.title = opts.title || "";
      this.inputResults = /* @__PURE__ */ new Map();
      this.value = null;
    }
    show() {
      return new Promise((resolve) => {
        const wrap = document.createElement("div");
        wrap.className = "kpl-dlg-wrap";
        wrap.dataset.theme = themeOf();
        const o = this.opts;
        const inputs = (o.customInputs || []).map((ci) => {
          const id = `kpl-ci-${ci.id}`;
          if (ci.type === "number" || ci.type === "text") {
            return `<label class="kpl-dlg-ci">${escHtml(ci.label)}<input id="${id}" type="${ci.type}" ${ci.min !== void 0 ? `min="${ci.min}"` : ""} ${ci.max !== void 0 ? `max="${ci.max}"` : ""} value="${escHtml(ci.defaultState ?? "")}" inputmode="${ci.type === "number" ? "numeric" : "text"}"></label>`;
          }
          return `<label class="kpl-dlg-ci ck"><input id="${id}" type="checkbox" ${ci.defaultState ? "checked" : ""}> ${escHtml(ci.label)}</label>`;
        }).join("");
        const isInput = this.type === POPUP_TYPE.INPUT;
        const isConfirm = this.type === POPUP_TYPE.CONFIRM || isInput;
        wrap.innerHTML = `<div class="kpl-dlg-back"></div><div class="kpl-dlg" role="dialog">
                ${this.title ? `<h3>${this.title}</h3>` : ""}
                <div class="kpl-dlg-body">${this.html || ""}</div>
                ${isInput ? `<input class="kpl-dlg-in" type="text" value="${escHtml(this.inputValue)}">` : ""}
                ${inputs}
                <div class="kpl-dlg-btns">
                    ${isConfirm ? `<button class="kpl-dlg-no">${escHtml(o.cancelButton || "취소")}</button>` : ""}
                    <button class="kpl-dlg-ok">${escHtml(o.okButton || "확인")}</button>
                </div></div>`;
        document.body.appendChild(wrap);
        const field = wrap.querySelector(".kpl-dlg-in");
        const done = (result) => {
          for (const ci of o.customInputs || []) {
            const el = wrap.querySelector(`#kpl-ci-${CSS.escape(ci.id)}`);
            if (el) this.inputResults.set(ci.id, el.type === "checkbox" ? el.checked : el.value);
          }
          this.value = isInput ? result === POPUP_RESULT.AFFIRMATIVE ? field.value : null : result;
          document.removeEventListener("keydown", key, true);
          wrap.remove();
          resolve(isInput ? this.value : result);
        };
        const key = (ev) => {
          if (ev.key === "Escape") {
            ev.stopPropagation();
            ev.preventDefault();
            done(POPUP_RESULT.CANCELLED);
          }
          if (ev.key === "Enter" && !ev.isComposing && (ev.target === field || ev.target?.closest?.(".kpl-dlg-ci"))) {
            ev.preventDefault();
            done(POPUP_RESULT.AFFIRMATIVE);
          }
        };
        document.addEventListener("keydown", key, true);
        wrap.querySelector(".kpl-dlg-back").addEventListener("click", () => done(POPUP_RESULT.CANCELLED));
        wrap.querySelector(".kpl-dlg-ok").addEventListener("click", () => done(POPUP_RESULT.AFFIRMATIVE));
        wrap.querySelector(".kpl-dlg-no")?.addEventListener("click", () => done(POPUP_RESULT.NEGATIVE));
        setTimeout(() => {
          if (field) {
            field.focus();
            field.select();
          }
        }, 30);
      });
    }
  };
  Popup.show = {
    confirm: (title, html, opts = {}) => new Popup(html, POPUP_TYPE.CONFIRM, "", { ...opts, title: title ? escHtml(title) : "" }).show(),
    input: (title, html, value = "") => new Popup(html, POPUP_TYPE.INPUT, value, { title: title ? escHtml(title) : "" }).show(),
    text: (title, html) => new Popup(html, POPUP_TYPE.TEXT, "", { title: title ? escHtml(title) : "" }).show()
  };

  // src/diff.js
  function hashText(s) {
    let h1 = 2166136261 ^ 0;
    let h2 = 16777619;
    const t = String(s ?? "");
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619);
      h2 = Math.imul(h2 ^ c, 1540483477);
    }
    return ((h1 >>> 0).toString(36) + (h2 >>> 0).toString(36)).padEnd(8, "0");
  }
  var tokens = (s) => String(s ?? "").match(/\s+|[^\s]+/g) || [];
  function diffTokens(aText, bText) {
    const a = tokens(aText);
    const b = tokens(bText);
    let pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
    let post = 0;
    while (post < a.length - pre && post < b.length - pre && a[a.length - 1 - post] === b[b.length - 1 - post]) post++;
    const A = a.slice(pre, a.length - post);
    const B = b.slice(pre, b.length - post);
    const mid = myers(A, B);
    const out = [];
    const push = (op, t) => {
      const last = out[out.length - 1];
      if (last && last.op === op) last.t += t;
      else out.push({ op, t });
    };
    if (pre) push("=", a.slice(0, pre).join(""));
    for (const [op, t] of mid) push(op, t);
    if (post) push("=", a.slice(a.length - post).join(""));
    return out;
  }
  function myers(a, b) {
    const n = a.length;
    const m = b.length;
    if (!n) return b.map((t) => ["+", t]);
    if (!m) return a.map((t) => ["-", t]);
    const max = n + m;
    if (max > 4e4) return [...a.map((t) => ["-", t]), ...b.map((t) => ["+", t])];
    const v = new Int32Array(2 * max + 2);
    const trace = [];
    const off = max;
    let found = -1;
    const t0 = performance.now();
    const giveUp = () => [...a.map((t) => ["-", t]), ...b.map((t) => ["+", t])];
    for (let d = 0; d <= max; d++) {
      /* 지금 단계에 필요한 칸만 저장 — 예전엔 매 단계 배열 전체를 복사해서 긴 글을 통째로 바꾸면 메모리·시간이 폭발했어요 */
      const lo = Math.max(0, off - d - 1);
      trace.push({ lo, arr: v.slice(lo, off + d + 2) });
      for (let k = -d; k <= d; k += 2) {
        let x2;
        if (k === -d || k !== d && v[off + k - 1] < v[off + k + 1]) x2 = v[off + k + 1];
        else x2 = v[off + k - 1] + 1;
        let y2 = x2 - k;
        while (x2 < n && y2 < m && a[x2] === b[y2]) {
          x2++;
          y2++;
        }
        v[off + k] = x2;
        if (x2 >= n && y2 >= m) {
          found = d;
          break;
        }
      }
      if (found >= 0) break;
      if (d > 2e3 || (d & 15) === 0 && performance.now() - t0 > 60) return giveUp();
    }
    const ops = [];
    let x = n;
    let y = m;
    for (let d = found; d > 0; d--) {
      const tv = trace[d];
      const at = (i) => tv.arr[i - tv.lo];
      const k = x - y;
      let prevK;
      if (k === -d || k !== d && at(off + k - 1) < at(off + k + 1)) prevK = k + 1;
      else prevK = k - 1;
      const prevX = at(off + prevK);
      const prevY = prevX - prevK;
      while (x > prevX && y > prevY) {
        ops.push(["=", a[x - 1]]);
        x--;
        y--;
      }
      if (x === prevX) {
        ops.push(["+", b[y - 1]]);
        y--;
      } else {
        ops.push(["-", a[x - 1]]);
        x--;
      }
    }
    while (x > 0 && y > 0) {
      ops.push(["=", a[x - 1]]);
      x--;
      y--;
    }
    return ops.reverse();
  }
  function diffStats(parts) {
    let plus = 0;
    let minus = 0;
    for (const p of parts) {
      const w = (p.t.match(/[^\s]+/g) || []).length;
      if (p.op === "+") plus += w;
      if (p.op === "-") minus += w;
    }
    return { plus, minus };
  }
  function diffSnippets(parts, max = 3, ctx = 18) {
    const out = [];
    for (let i = 0; i < parts.length && out.length < max; i++) {
      const p = parts[i];
      if (p.op === "=") continue;
      let del = "";
      let add = "";
      let j = i;
      while (j < parts.length && parts[j].op !== "=") {
        if (parts[j].op === "-") del += parts[j].t;
        else add += parts[j].t;
        j++;
      }
      const before = i > 0 ? parts[i - 1].t.slice(-ctx) : "";
      const after = j < parts.length ? parts[j].t.slice(0, ctx) : "";
      out.push({ before: before.replace(/\s+/g, " "), del: del.trim(), add: add.trim(), after: after.replace(/\s+/g, " ") });
      i = j - 1;
    }
    return out;
  }
  function sentences(s) {
    return String(s ?? "").match(/[^.!?。！？\n]*(?:[.!?。！？]+["”’'」』)\]]*|\n|$)\s*/g)?.filter((x) => x !== "") || [];
  }
  function sentenceHunks(aText, bText) {
    const a = sentences(aText);
    const b = sentences(bText);
    const ops = myers(a.map((x) => x.trim()), b.map((x) => x.trim()));
    const out = [];
    let ia = 0;
    let ib = 0;
    for (const [op] of ops) {
      if (op === "=") {
        const last = out[out.length - 1];
        if (last?.kind === "same") last.text += b[ib];
        else out.push({ kind: "same", text: b[ib] });
        ia++;
        ib++;
      } else {
        let last = out[out.length - 1];
        if (last?.kind !== "change") {
          last = { kind: "change", before: [], after: [] };
          out.push(last);
        }
        if (op === "-") last.before.push(a[ia++]);
        else last.after.push(b[ib++]);
      }
    }
    return out;
  }

  // src/metrics.js
  var SENT_END = /(?<=[.!?…。！？])(?=\s|["”’'」』*]|$)|(?<=다)(?=\s*\n)/g;
  function measure(raw) {
    const text = String(raw || "").replace(/\r/g, "").replace(/<[^>]+>/g, "").trim();
    const flat = text.replace(/\s+/g, "");
    const len = flat.length || 0;
    if (!len) return null;
    const paras = text.split(/\n\s*\n+/).map((p) => p.trim()).filter(Boolean);
    const sentences2 = text.split(SENT_END).map((x) => x.replace(/^[\s"“”'’」』*]+|[\s]+$/g, "")).filter((x) => x.replace(/\s/g, "").length > 1);
    const sl = sentences2.map((x) => x.replace(/\s/g, "").length);
    const mean = sl.length ? sl.reduce((a, b) => a + b, 0) / sl.length : len;
    const sd = sl.length > 1 ? Math.sqrt(sl.reduce((a, b) => a + (b - mean) ** 2, 0) / (sl.length - 1)) : 0;
    const inQuotes = (text.match(/["“][^"“”]*["”]|「[^」]*」|『[^』]*』/g) || []).join("").replace(/\s/g, "").length;
    const inStars = (text.match(/\*[^*\n]+\*/g) || []).join("").replace(/[\s*]/g, "").length;
    const ends = sentences2.map((x) => x.replace(/["”’'」』*.!?…。\s]+$/g, "").slice(-2)).filter(Boolean);
    const words = text.replace(/[*"“”'’「」『』.,!?…·~\-—()[\]]/g, " ").split(/\s+/).filter(Boolean);
    const tri = /* @__PURE__ */ new Map();
    for (let i = 0; i + 2 < words.length; i++) {
      const t = `${words[i]} ${words[i + 1]} ${words[i + 2]}`;
      tri.set(t, (tri.get(t) || 0) + 1);
    }
    let rep = 0;
    for (const c of tri.values()) if (c > 1) rep += c - 1;
    const head = words.slice(0, 200);
    return {
      len,
      sent: mean,
      rhythm: mean ? sd / mean : 0,
      longShare: sl.length ? sl.filter((x) => x > 60).length / sl.length : 0,
      para: paras.length ? len / paras.length : len,
      dialogue: inQuotes / len,
      action: inStars / len,
      endings: ends.length ? new Set(ends).size / ends.length : 0,
      repeat: tri.size ? rep / Math.max(1, words.length - 2) : 0,
      lexical: head.length ? new Set(head).size / head.length : 0,
      comma: sl.length ? (text.match(/[,，]/g) || []).length / sl.length : 0
    };
  }

  // src/core.js
  var MODULE = "promptlab";
  var APP = "프롬프트 랩";
  var defaultSettings = Object.freeze({
    presets: {},
    // presetId → { name, tracked, baseline, versions: [], lastSig }
    blobs: {},
    // hash → section text (shared between versions)
    samples: [],
    // replies linked to versions
    experiments: [],
    pins: {},
    // presetId → [section id] pinned to the top of 편집
    recents: {},
    // presetId → [section id] most recently edited first
    aiConnection: "",
    autoEval: false,
    // read every tracked reply with AI (one API call each)
    evals: {},
    // reply text hash → AI reading
    current: null,
    // preset in view
    theme: "auto",
    fabHidden: false,
    fabPos: null
  });
  var state = { open: false, tab: "edit", q: "", drafts: {}, opened: /* @__PURE__ */ new Set(), ask: "", saveState: {}, ddOpen: /* @__PURE__ */ new Set(), session: null, filter: "all", reroll: null, view: null, compare: null, busy: null, abort: null, openRows: /* @__PURE__ */ new Set(), full: {} };
  var app = { render: () => {
  } };
  function getSettings() {
    if (!extensionSettings[MODULE]) extensionSettings[MODULE] = structuredClone(defaultSettings);
    const s = extensionSettings[MODULE];
    for (const k of Object.keys(defaultSettings)) if (!Object.hasOwn(s, k)) s[k] = structuredClone(defaultSettings[k]);
    return s;
  }
  var save = () => saveSettingsDebounced();
  var esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  var cut = (t, n) => {
    t = String(t ?? "");
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };
  /* 창 꾸미기(스킨): 기본 말고는 밝기가 정해져 있어요 */
  var SKINS = [["default", "기본"], ["notebook", "연구 노트"], ["manila", "마닐라 폴더"], ["herbarium", "식물 표본집"], ["watercolor", "수채 스케치북"], ["dawn", "새벽 창가"], ["rain", "비 오는 창"]];
  var SKIN_MODE = { notebook: "light", manila: "light", herbarium: "light", watercolor: "light", dawn: "light", rain: "light" };
  var resolveTheme = () => {
    const st = getSettings();
    const k = SKIN_MODE[st.skin] ? st.skin : "default";
    try {
      const h = document.documentElement;
      if (k === "default") {
        if (h.dataset.kplSkin) delete h.dataset.kplSkin;
      } else if (h.dataset.kplSkin !== k) h.dataset.kplSkin = k;
    } catch {
    }
    if (SKIN_MODE[k]) return SKIN_MODE[k];
    const t = st.theme;
    return t === "light" || t === "dark" ? t : hostTheme();
  };
  var newId = (p = "v") => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  function storageBytes() {
    try {
      return new TextEncoder().encode(JSON.stringify(getSettings())).length;
    } catch {
      return 0;
    }
  }
  var bool = (v) => v === true || v === "true";
  var parse = (v, f) => {
    if (v && typeof v === "object") return v;
    try {
      return JSON.parse(v);
    } catch {
      return f;
    }
  };
  var fmtTime = (t) => {
    const d = new Date(t);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };
  /* 휴지통·숨김 표시가 붙은 항목은 지운 걸로 봐요 */
  var gone = (r) => !!(r && (r.deletedAt || r.deleted_at || r.trashedAt || bool(r.deleted) || bool(r.isDeleted) || bool(r.trashed) || bool(r.archived) || bool(r.hidden) || bool(r.isHidden) || /^(deleted|trashed|archived|hidden)$/i.test(String(r.status || ""))));
  /* 실리 화면이 들고 있는 프리셋 목록(있으면) — 화면에 안 보이는 프리셋은 확장에서도 빼요 */
  function marinaraPresetIds() {
    try {
      const qc = globalThis.__MARINARA_HOST__?.queryClient;
      if (!qc?.getQueriesData) return null;
      let ids = null;
      for (const [key, data] of qc.getQueriesData({ predicate: (q) => /^(presets|prompts|prompt-presets)$/i.test(String(q?.queryKey?.[0] ?? "")) && q.queryKey.length === 1 })) {
        const arr = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : Array.isArray(data?.presets) ? data.presets : null;
        if (!arr || !arr.length || !arr.every((x) => x && typeof x.id === "string")) continue;
        ids = ids || new Set();
        for (const x of arr) if (!gone(x)) ids.add(x.id);
      }
      return ids;
    } catch {
      return null;
    }
  }
  async function listPresets() {
    const rows = await api(`/api/prompts?_=${Date.now()}`).catch((err) => {
      if (err?.status === 400) return api("/api/prompts");
      throw err;
    });
    const seen = marinaraPresetIds();
    return (Array.isArray(rows) ? rows : []).filter((p) => p?.id && !gone(p) && (!seen || seen.has(p.id))).map((p) => ({ id: p.id, name: p.name, isDefault: bool(p.isDefault), updatedAt: p.updatedAt, author: p.author || "" }));
  }
  async function readPreset(presetId) {
    const full = await api(`/api/prompts/${encodeURIComponent(presetId)}/full`);
    const preset = full?.preset || {};
    const rows = Array.isArray(full?.sections) ? full.sections : [];
    const groups = (Array.isArray(full?.groups) ? full.groups : []).map((g) => ({ gid: g.id, name: g.name || "(그룹)", en: bool(g.enabled) }));
    const order = parse(preset.sectionOrder, []);
    const pos = new Map(order.map((id, i) => [id, i]));
    const live = rows.filter((r) => r?.id && !gone(r));
    rows.length = 0;
    rows.push(...live);
    rows.sort((a, b) => (pos.has(a.id) ? pos.get(a.id) : 1e6 + (a.injectionOrder || 0)) - (pos.has(b.id) ? pos.get(b.id) : 1e6 + (b.injectionOrder || 0)));
    return {
      preset: { id: preset.id || presetId, name: preset.name || "(이름 없음)" },
      sections: rows.map((r) => ({
        sid: r.id,
        ident: r.identifier,
        name: r.name || r.identifier || "(이름 없음)",
        role: r.role || "system",
        en: bool(r.enabled),
        marker: bool(r.isMarker),
        content: String(r.content ?? ""),
        g: r.groupId || null,
        gOff: !!(r.groupId && groups.find((x) => x.gid === r.groupId && !x.en)),
        inj: `${r.injectionPosition ?? ""}|${r.injectionDepth ?? ""}`
      })),
      groups,
      choiceBlocks: (Array.isArray(full?.choiceBlocks) ? full.choiceBlocks : []).map((c) => ({
        v: c.variableName,
        q: c.question || c.variableName,
        multi: bool(c.multiSelect),
        opts: (parse(c.options, []) || []).map((o) => ({ value: String(o?.value ?? ""), label: String(o?.label ?? o?.value ?? "") }))
      })),
      defaultChoices: parse(preset.defaultChoices, {}) || {},
      params: parse(preset.parameters, {}) || {},
      wrap: preset.wrapFormat || "",
      chatPromptPresetId: null
    };
  }
  var PARAM_KEYS = ["temperature", "topP", "topK", "minP", "maxTokens", "frequencyPenalty", "presencePenalty", "reasoningEffort", "verbosity", "assistantPrefill"];
  var PARAM_NAME = { temperature: "온도", topP: "Top P", topK: "Top K", minP: "Min P", maxTokens: "최대 토큰", frequencyPenalty: "빈도 페널티", presencePenalty: "존재 페널티", reasoningEffort: "추론 강도", verbosity: "말 길이", assistantPrefill: "답변 시작 문구" };
  var pickParams = (o) => {
    const r = {};
    for (const k of PARAM_KEYS) if (o && o[k] !== void 0 && o[k] !== null && o[k] !== "") r[k] = typeof o[k] === "string" ? o[k].slice(0, 200) : o[k];
    return r;
  };
  function choiceLabels(blocks, chosen) {
    const out = {};
    for (const b of blocks) {
      const sel = chosen[b.v];
      const vals = sel === void 0 ? b.opts[0] ? [b.opts[0].value] : [] : Array.isArray(sel) ? sel : [sel];
      const labels = vals.map((v) => b.opts.find((o) => o.value === v)?.label ?? v).filter((x) => x !== "");
      out[b.v] = { q: cut(b.q, 60), v: labels.length ? labels.join(", ") : "(끔)" };
    }
    return out;
  }
  async function chatContext(presetId, chatId, full) {
    const chat = await api(`/api/chats/${encodeURIComponent(chatId)}`);
    const meta = parse(chat?.metadata, {}) || {};
    const chosen = chat?.promptPresetId === presetId ? { ...full.defaultChoices, ...meta.presetChoices || {} } : { ...full.defaultChoices };
    let model = "";
    try {
      const conn = chat?.mode === "roleplay" || chat?.connectionId ? await effectiveConnection(chat) : null;
      const ov = meta.modelOverride;
      model = (ov && ov.model && ov.connectionId === chat?.connectionId ? ov.model : "") || conn?.model || conn?.name || (chat?.connectionId === "random" ? "랜덤" : "");
    } catch {
    }
    const cards = {};
    const ids = Array.isArray(chat?.characterIds) ? chat.characterIds : parse(chat?.characterIds, []) || [];
    await Promise.all(ids.slice(0, 6).map(async (id) => {
      try {
        const c = await api(`/api/characters/${encodeURIComponent(id)}`);
        const d = parse(c?.data, c?.data || {}) || {};
        cards[id] = { n: cut(d.name || c?.name || "캐릭터", 30), h: hashText(CARD_KEYS.map((k) => String(d[k] ?? "")).join("␞")) };
      } catch {
      }
    }));
    let persona = null;
    if (chat?.personaId) {
      try {
        const p = await api(`/api/characters/personas/${encodeURIComponent(chat.personaId)}`);
        if (p) persona = { id: chat.personaId, n: cut(p.name || "페르소나", 30), h: hashText(PERSONA_KEYS.map((k) => String(p[k] ?? "")).join("␞")) };
      } catch {
      }
    }
    return { chat: chatId, choices: choiceLabels(full.choiceBlocks, chosen), model, cparams: pickParams(parse(meta.chatParameters, {}) || {}), cards, persona };
  }
  var CARD_KEYS = ["name", "description", "personality", "scenario", "mes_example", "system_prompt", "post_history_instructions"];
  var PERSONA_KEYS = ["name", "description", "personality", "scenario", "backstory", "appearance"];
  var sigOf = (secs) => hashText(secs.map((x) => `${x.sid}|${x.name}|${x.role}|${x.en ? 1 : 0}|${x.h}`).join("\n"));
  var stable = (o) => o && typeof o === "object" ? Array.isArray(o) ? `[${o.map(stable).join(",")}]` : `{${Object.keys(o).sort().map((k) => `${k}:${stable(o[k])}`).join(",")}}` : JSON.stringify(o);
  var sigOf2 = (secs, ext) => hashText(`${secs.map((x) => `${x.sid}|${x.name}|${x.role}|${x.en ? 1 : 0}|${x.h}|${x.g || ""}|${x.inj || ""}`).join("\n")}
#${stable(ext)}`);
  var blob = (h) => getSettings().blobs[h] ?? "";
  var presetRec = (id) => getSettings().presets[id] || null;
  function ensureRec(id, name) {
    const s = getSettings();
    if (!s.presets[id]) s.presets[id] = { name, tracked: true, baseline: null, versions: [], lastSig: "" };
    if (name) s.presets[id].name = name;
    return s.presets[id];
  }
  function changeLog(prev, next, pext = null, next_ext = null) {
    const log = { added: [], removed: [], modified: [], toggled: [], renamed: [], roles: [], moved: false, groups: [], choices: [], params: [], inj: [], model: null, wrap: null, cards: [], persona: null };
    if (!prev) {
      log.first = true;
      return log;
    }
    if (pext && next_ext) {
      for (const [gid, g] of Object.entries(next_ext.groups || {})) {
        const o = pext.groups?.[gid];
        if (o && o.en !== g.en) log.groups.push({ name: g.n, en: g.en });
      }
      for (const [k, c] of Object.entries(next_ext.choices || {})) {
        const o = pext.choices?.[k];
        if (o && o.v !== c.v) log.choices.push({ q: c.q, from: o.v, to: c.v });
      }
      const pp = { ...pext.params || {}, ...pext.cparams || {} };
      const np = { ...next_ext.params || {}, ...next_ext.cparams || {} };
      for (const k of /* @__PURE__ */ new Set([...Object.keys(pp), ...Object.keys(np)])) if (stable(pp[k]) !== stable(np[k])) log.params.push({ k, from: pp[k] ?? "기본", to: np[k] ?? "기본" });
      if (pext.model && next_ext.model && pext.model !== next_ext.model) log.model = { from: pext.model, to: next_ext.model };
      if (pext.wrap && next_ext.wrap && pext.wrap !== next_ext.wrap) log.wrap = { from: pext.wrap, to: next_ext.wrap };
      for (const [id, c] of Object.entries(next_ext.cards || {})) {
        const o = pext.cards?.[id];
        if (o && o.h !== c.h) log.cards.push({ name: c.n });
      }
      if (pext.persona && next_ext.persona && pext.chat && pext.chat === next_ext.chat) {
        if (pext.persona.id !== next_ext.persona.id) log.persona = { from: pext.persona.n, to: next_ext.persona.n };
        else if (pext.persona.h !== next_ext.persona.h) log.persona = { edit: true, to: next_ext.persona.n };
      }
    }
    const before = new Map(prev.map((x) => [x.sid, x]));
    const after = new Map(next.map((x) => [x.sid, x]));
    const byIdent = new Map(prev.filter((x) => x.ident).map((x) => [x.ident, x]));
    const byName = /* @__PURE__ */ new Map();
    for (const x of prev) if (!byName.has(x.name)) byName.set(x.name, x);
    const taken = /* @__PURE__ */ new Set();
    const match = (x) => {
      const bySid = before.get(x.sid);
      if (bySid) return bySid;
      const i = x.ident ? byIdent.get(x.ident) : null;
      if (i && !after.has(i.sid) && !taken.has(i.sid)) return i;
      const n = byName.get(x.name);
      if (n && !after.has(n.sid) && !taken.has(n.sid)) return n;
      return null;
    };
    const seen = /* @__PURE__ */ new Set();
    const matched = /* @__PURE__ */ new Map();
    for (const x of next) {
      const o = match(x);
      if (o) {
        taken.add(o.sid);
        matched.set(x, o);
      }
    }
    for (const x of next) {
      const o = matched.get(x);
      if (!o) {
        log.added.push({ name: x.name, words: (blob(x.h).match(/[^\s]+/g) || []).length });
        continue;
      }
      seen.add(o.sid);
      if (o.name !== x.name) log.renamed.push({ from: o.name, to: x.name });
      if (o.role && x.role && o.role !== x.role && !x.marker) log.roles.push({ name: x.name, from: o.role, to: x.role });
      if (o.en !== x.en) log.toggled.push({ name: x.name, en: x.en });
      if (o.inj && x.inj && o.inj !== x.inj) log.inj.push({ name: x.name, from: o.inj, to: x.inj });
      if (o.h !== x.h) {
        const parts = diffTokens(blob(o.h), blob(x.h));
        log.modified.push({ name: x.name, ...diffStats(parts), snip: diffSnippets(parts, 2), hFrom: o.h, hTo: x.h });
      }
    }
    for (const o of prev) if (!seen.has(o.sid)) log.removed.push({ name: o.name });
    const keptPrev = prev.filter((o) => seen.has(o.sid)).map((o) => o.sid);
    const keptNext = next.map((x) => matched.get(x)?.sid).filter(Boolean);
    log.moved = keptPrev.join() !== keptNext.join();
    return log;
  }
  var spanCache = /* @__PURE__ */ new Map();
  function versionLog(pa, va, pb, vb) {
    const key = `${pa}:${va.id}>${pb}:${vb.id}`;
    if (spanCache.has(key)) return spanCache.get(key);
    if (spanCache.size > 300) spanCache.clear();
    const log = changeLog(va.sections, vb.sections, va.ext || null, vb.ext || null);
    if (pa !== pb) {
      log.preset = { from: presetRec(pa)?.name || "(지운 프리셋)", to: presetRec(pb)?.name || "(지운 프리셋)" };
      log.groups = [];
      const og = Object.values(va.ext?.groups || {});
      for (const g of Object.values(vb.ext?.groups || {})) {
        const o = og.find((x) => x.n === g.n);
        if (o && o.en !== g.en) log.groups.push({ name: g.n, en: g.en });
      }
    }
    spanCache.set(key, log);
    return log;
  }
  function stepsBetween(presetId, va, vb) {
    const vs = presetRec(presetId)?.versions || [];
    return Math.abs(vs.indexOf(vb) - vs.indexOf(va));
  }
  function sinceLastReply(sample) {
    const s = getSettings();
    const v = versionOf(sample.presetId, sample.versionId);
    if (!v) return null;
    const pool = s.samples.filter((x) => x.source === "chat" && x.at < sample.at && x.id !== sample.id && versionOf(x.presetId, x.versionId));
    let earlier = pool.filter((x) => x.chatId && x.chatId === sample.chatId);
    if (!earlier.length) earlier = pool.filter((x) => x.presetId === sample.presetId);
    const prev = earlier.length ? earlier.reduce((a, b) => b.at > a.at ? b : a) : null;
    if (!prev) return { prev: null, pv: null, v, same: false, cross: false, log: null };
    const pv = versionOf(prev.presetId, prev.versionId);
    const cross = prev.presetId !== sample.presetId;
    if (!cross && pv.id === v.id) return { prev, pv, v, same: true, cross, log: null };
    return { prev, pv, v, same: false, cross, log: versionLog(prev.presetId, pv, sample.presetId, v) };
  }
  var isEmptyLog = (l) => l && !l.first && !l.added.length && !l.removed.length && !l.modified.length && !l.toggled.length && !l.renamed.length && !(l.roles || []).length && !l.moved && !(l.groups || []).length && !(l.choices || []).length && !(l.params || []).length && !(l.inj || []).length && !l.model && !l.wrap && !(l.cards || []).length && !l.persona && !l.preset;
  async function snapshot(presetId, { note = "", reason = "auto", force = false, chatId = null } = {}) {
    const full = await readPreset(presetId);
    const { preset, sections } = full;
    const s = getSettings();
    const rec2 = ensureRec(presetId, preset.name);
    const secs = sections.map((x) => {
      const h = hashText(x.content);
      if (!Object.hasOwn(s.blobs, h)) s.blobs[h] = x.content;
      return { sid: x.sid, ident: x.ident, name: x.name, role: x.role, en: x.en, marker: x.marker, h, g: x.g, inj: x.inj };
    });
    const last = rec2.versions[rec2.versions.length - 1];
    const ext = { groups: Object.fromEntries(full.groups.map((g) => [g.gid, { n: g.name, en: g.en }])), wrap: full.wrap, params: pickParams(full.params) };
    if (chatId) {
      try {
        Object.assign(ext, await chatContext(presetId, chatId, full));
      } catch (err) {
        console.warn(LOG, "chat context", err);
      }
    }
    for (const k of ["choices", "model", "cparams", "chat", "cards", "persona"]) if (ext[k] === void 0) ext[k] = last?.ext?.[k] ?? (k === "choices" ? choiceLabels(full.choiceBlocks, full.defaultChoices) : k === "model" ? "" : k === "chat" || k === "persona" ? null : {});
    const sig = sigOf2(secs, ext);
    if (last && !last.ext && last.sig === sigOf(secs) && !force) {
      last.sections = secs;
      last.ext = ext;
      last.sig = sig;
      if (note && !last.note) last.note = note;
      save();
      return last;
    }
    if (last && last.sig === sig && !force) {
      if (note && !last.note) {
        last.note = note;
        save();
      }
      return last;
    }
    const log = changeLog(last?.sections || null, secs, last?.ext || null, ext);
    if (last && !force && isEmptyLog(log)) {
      last.sections = secs;
      last.ext = ext;
      last.sig = sig;
      if (note && !last.note) last.note = note;
      save();
      return last;
    }
    const v = { id: newId("v"), no: (last?.no || 0) + 1, at: Date.now(), reason, note, sig, sections: secs, ext, log };
    rec2.versions.push(v);
    rec2.lastSig = sig;
    save();
    return v;
  }
  function versionOf(presetId, versionId) {
    return presetRec(presetId)?.versions.find((v) => v.id === versionId) || null;
  }
  function deleteVersion(presetId, versionId) {
    const s = getSettings();
    const rec2 = presetRec(presetId);
    if (!rec2) return;
    const i = rec2.versions.findIndex((v) => v.id === versionId);
    if (i < 0) return;
    rec2.versions.splice(i, 1);
    if (rec2.versions[i]) rec2.versions[i].log = changeLog(rec2.versions[i - 1]?.sections || null, rec2.versions[i].sections, rec2.versions[i - 1]?.ext || null, rec2.versions[i].ext || null);
    if (rec2.baseline === versionId) rec2.baseline = null;
    s.samples = s.samples.filter((x) => x.versionId !== versionId);
    gcBlobs();
    save();
  }
  function gcBlobs() {
    const s = getSettings();
    const used = /* @__PURE__ */ new Set();
    for (const r of Object.values(s.presets)) for (const v of r.versions) {
      for (const x of v.sections) used.add(x.h);
      for (const m of v.log?.modified || []) {
        if (m.hFrom) used.add(m.hFrom);
        if (m.hTo) used.add(m.hTo);
      }
    }
    for (const h of Object.keys(s.blobs)) if (!used.has(h)) delete s.blobs[h];
  }
  async function restore(fromPreset, versionId, onStep, into = null) {
    const target = versionOf(fromPreset, versionId);
    if (!target) throw new Error("버전을 찾을 수 없어요.");
    const presetId = into || fromPreset;
    if (!into) await snapshot(presetId, { reason: "before-restore" });
    const { sections: now } = await readPreset(presetId);
    const nowById = new Map(into ? [] : now.map((x) => [x.sid, x]));
    const nowByIdent = new Map(now.filter((x) => x.ident).map((x) => [x.ident, x]));
    const nowByName = new Map(now.map((x) => [x.name, x]));
    const base = `/api/prompts/${encodeURIComponent(presetId)}/sections`;
    const order = [];
    const keep = /* @__PURE__ */ new Set();
    let i = 0;
    for (const t of target.sections) {
      onStep?.(++i, target.sections.length);
      const cur2 = nowById.get(t.sid) || (t.ident && !keep.has(nowByIdent.get(t.ident)?.sid) ? nowByIdent.get(t.ident) : null) || (into && !keep.has(nowByName.get(t.name)?.sid) ? nowByName.get(t.name) : null);
      const content = blob(t.h);
      if (cur2) {
        keep.add(cur2.sid);
        order.push(cur2.sid);
        const patch = {};
        if (cur2.name !== t.name) patch.name = t.name;
        if (cur2.content !== content) patch.content = content;
        if (cur2.role !== t.role) patch.role = t.role;
        if (cur2.en !== t.en) patch.enabled = t.en;
        if (Object.keys(patch).length) await api(`${base}/${encodeURIComponent(cur2.sid)}`, { method: "PATCH", body: patch });
      } else {
        const made = await api(base, { method: "POST", body: { identifier: t.ident || newId("blk"), name: t.name, content, role: t.role, enabled: t.en, isMarker: !!t.marker } });
        if (made?.id) {
          keep.add(made.id);
          order.push(made.id);
        }
      }
    }
    for (const x of now) {
      if (keep.has(x.sid) || x.marker) continue;
      await api(`${base}/${encodeURIComponent(x.sid)}`, { method: "DELETE" });
    }
    for (const x of now) if (x.marker && !keep.has(x.sid)) order.push(x.sid);
    if (order.length) await api(`${base}/reorder`, { method: "PUT", body: { sectionIds: order } });
    if (target.ext) {
      const { groups: nowGroups, params: nowParams, wrap: nowWrap } = await readPreset(presetId);
      for (const g of nowGroups) {
        const t = target.ext.groups?.[g.gid] || (into ? Object.values(target.ext.groups || {}).find((x) => x.n === g.name || x.n === g.n) : null);
        if (t && t.en !== g.en) await api(`/api/prompts/${encodeURIComponent(presetId)}/groups/${encodeURIComponent(g.gid)}`, { method: "PATCH", body: { enabled: t.en } });
      }
      const patch = {};
      const want = target.ext.params || {};
      if (Object.keys(want).some((k) => stable(want[k]) !== stable(nowParams?.[k]))) patch.parameters = want;
      if (target.ext.wrap && target.ext.wrap !== nowWrap) patch.wrapFormat = target.ext.wrap;
      if (Object.keys(patch).length) await api(`/api/prompts/${encodeURIComponent(presetId)}`, { method: "PATCH", body: patch });
    }
    refreshMarinara();
    if (into) return null;
    return snapshot(presetId, { reason: "restore", note: `v${target.no}로 되돌림` });
  }
  async function saveAsNewPreset(presetId, versionId, name, onStep) {
    const copy = await api(`/api/prompts/${encodeURIComponent(presetId)}/duplicate`, { method: "POST", body: {} });
    const id = copy?.id || copy?.preset?.id;
    if (!id) throw new Error("새 프리셋을 만들지 못했어요.");
    try {
      await api(`/api/prompts/${encodeURIComponent(id)}`, { method: "PATCH", body: { name: String(name).slice(0, 190) } });
      if (versionId) await restore(presetId, versionId, onStep, id);
    } catch (err) {
      await api(`/api/prompts/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {
      });
      throw err;
    }
    presetCache.list = null;
    refreshMarinara();
    return id;
  }
  async function exportVersion(presetId, versionId, label) {
    const tmp = await saveAsNewPreset(presetId, versionId, label);
    try {
      return await exportPreset(tmp);
    } finally {
      await api(`/api/prompts/${encodeURIComponent(tmp)}`, { method: "DELETE" }).catch(() => {
      });
      presetCache.list = null;
      refreshMarinara();
    }
  }
  async function exportPreset(presetId) {
    const r = await apiRaw(`/api/prompts/${encodeURIComponent(presetId)}/export`);
    return r.text();
  }
  var presetCache = { list: null, at: 0 };
  /* 실리가 답변을 만들 때 실제로 쓰는 연결(Model): 채팅 설정에서 모델을 바꾸면 채팅의 연결 자체가 바뀌어요.
     연결이 없거나(기본 모델 따라가기) 지워졌으면 기본(Main) 연결로 답해요. 랜덤·내장 모델은 연결 프리셋이 없어요 */
  async function effectiveConnection(chat) {
    const cid = chat?.connectionId || null;
    if (cid === "random" || cid === "__local_sidecar__") return null;
    const list = await connections(true);
    return (cid && list.find((c) => c.id === cid)) || list.find((c) => c.isDefault === true || String(c.isDefault) === "true") || null;
  }
  /* 서버와 같은 순서: 롤플이면 연결의 프리셋 → 채팅 프리셋. 없는(지워진) 프리셋은 건너뛰고 다음 걸 써요 */
  async function presetInfoForChat(chatId) {
    const chat = await api(`/api/chats/${encodeURIComponent(chatId)}`);
    const conn = chat?.mode === "roleplay" ? await effectiveConnection(chat) : null;
    const cands = [];
    if (conn?.promptPresetId) cands.push({ id: conn.promptPresetId, source: "connection" });
    if (chat?.promptPresetId && !cands.some((c) => c.id === chat.promptPresetId)) cands.push({ id: chat.promptPresetId, source: "chat" });
    if (!cands.length) return null;
    if (!presetCache.list || Date.now() - presetCache.at > 6e4 || cands.some((c) => !presetCache.list.find((p) => p.id === c.id))) {
      presetCache.list = await listPresets();
      presetCache.at = Date.now();
    }
    const hit = cands.find((c) => presetCache.list.find((p) => p.id === c.id));
    return hit ? { ...hit, chatPresetId: chat?.promptPresetId || null, conn } : null;
  }
  async function presetForChat(chatId) {
    return (await presetInfoForChat(chatId))?.id || null;
  }
  async function applyPresetToChat(chatId, presetId) {
    const chat = await api(`/api/chats/${encodeURIComponent(chatId)}`);
    let changed = false;
    if (chat?.promptPresetId !== presetId) {
      await api(`/api/chats/${encodeURIComponent(chatId)}`, { method: "PATCH", body: { promptPresetId: presetId } });
      changed = true;
    }
    let blocker = null;
    if (chat?.mode === "roleplay") {
      const conn = await effectiveConnection(chat);
      if (conn?.promptPresetId && conn.promptPresetId !== presetId && (presetCache.list || await listPresets()).find((p) => p.id === conn.promptPresetId)) blocker = { id: conn.id, name: conn.name || conn.model || "연결", presetId: conn.promptPresetId };
    }
    refreshMarinaraChat();
    return { changed, blocker };
  }
  async function applyPresetToConnection(connectionId, presetId) {
    await api(`/api/connections/${encodeURIComponent(connectionId)}`, { method: "PATCH", body: { promptPresetId: presetId } });
    await connections(true);
    refreshMarinaraChat();
  }
  async function deleteReplyInMarinara(chatId, msgId, th) {
    if (!chatId || !msgId) return "gone";
    let list;
    try {
      list = await getSwipes(chatId, msgId);
    } catch (err) {
      if (err.status === 404) return "gone";
      throw err;
    }
    const msg = await api(`/api/chats/${encodeURIComponent(chatId)}/messages?limit=200`).then((r) => (Array.isArray(r) ? r : r?.messages || r?.items || []).find((m) => m.id === msgId)).catch(() => null);
    if (!list.length) {
      if (!msg || hashText(msg.content) !== th) return "gone";
      list = [{ index: 0, content: msg.content }];
    }
    const hit = list.find((w) => hashText(w.content) === th);
    if (!hit) return "gone";
    if (list.length > 1) {
      await api(`/api/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msgId)}/swipes/${Number(hit.index) || 0}`, { method: "DELETE" });
      refreshMarinaraChat();
      return "swipe";
    }
    await api(`/api/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msgId)}`, { method: "DELETE" });
    refreshMarinaraChat();
    return "message";
  }
  async function replyDeleteKind(chatId, msgId, th) {
    try {
      const list = await getSwipes(chatId, msgId);
      if (list.length > 1) return list.some((w) => hashText(w.content) === th) ? "swipe" : "gone";
      return "message";
    } catch {
      return "gone";
    }
  }
  function ignoreReplies(list) {
    const s = getSettings();
    s.ignored = [...s.ignored || [], ...list.map((x) => `${x.msgId}:${x.th}`)].slice(-500);
    save();
  }
  function forgetPreset(id) {
    const s = getSettings();
    if (!s.presets[id] && !s.samples.some((x) => x.presetId === id)) return false;
    delete s.presets[id];
    s.samples = s.samples.filter((x) => x.presetId !== id);
    if (s.todos) delete s.todos[id];
    if (s.pins) delete s.pins[id];
    if (s.recents) delete s.recents[id];
    for (const k of Object.keys(s.edH || {})) if (k.startsWith(`${id}:`)) delete s.edH[k];
    if (s.current === id) s.current = null;
    gcBlobs();
    presetCache.list = null;
    save();
    return true;
  }
  function presetsChanged() {
    presetCache.list = null;
  }
  async function addBlock(presetId, { name, afterSid = null, groupId = null, order = [] }) {
    await snapshot(presetId).catch(() => {
    });
    const base = `/api/prompts/${encodeURIComponent(presetId)}/sections`;
    const made = await api(base, { method: "POST", body: { identifier: newId("blk"), name, content: "", role: "system", enabled: true, groupId: groupId || null } });
    const sid = made?.id;
    if (sid && afterSid && order.length) {
      const ids = order.filter((x) => x !== sid);
      const at = ids.indexOf(afterSid);
      ids.splice(at < 0 ? ids.length : at + 1, 0, sid);
      await api(`${base}/reorder`, { method: "PUT", body: { sectionIds: ids } });
    }
    refreshMarinara();
    await snapshot(presetId, { reason: "edit", note: `「${name}」 토글 추가` }).catch(() => {
    });
    return sid;
  }
  function abortGeneration(chatId) {
    return api("/api/generate/abort", { method: "POST", body: { chatId } });
  }
  async function reorderBlocks(presetId, ids) {
    await snapshot(presetId).catch(() => {
    });
    await api(`/api/prompts/${encodeURIComponent(presetId)}/sections/reorder`, { method: "PUT", body: { sectionIds: ids } });
    refreshMarinara();
    await snapshot(presetId, { reason: "edit", note: "토글 순서 변경" }).catch(() => {
    });
  }
  async function removeBlock(presetId, sid, name) {
    await snapshot(presetId).catch(() => {
    });
    await api(`/api/prompts/${encodeURIComponent(presetId)}/sections/${encodeURIComponent(sid)}`, { method: "DELETE" });
    const s = getSettings();
    if (s.pins?.[presetId]) s.pins[presetId] = s.pins[presetId].filter((x) => x !== sid);
    for (const t of s.todos?.[presetId] || []) if (t.sid === sid) t.sid = null;
    delete s.edH?.[`${presetId}:${sid}`];
    refreshMarinara();
    await snapshot(presetId, { reason: "edit", note: `「${name}」 토글 삭제` }).catch(() => {
    });
  }
  async function deletePreset(presetId) {
    await api(`/api/prompts/${encodeURIComponent(presetId)}`, { method: "DELETE" });
    forgetPreset(presetId);
    refreshMarinara();
  }
  async function resetLab(presetId) {
    const s = getSettings();
    const gone = s.samples.filter((x) => x.presetId === presetId);
    const ths = new Set(gone.map((x) => x.th));
    const msgs = new Set(gone.map((x) => x.msgId));
    s.samples = s.samples.filter((x) => x.presetId !== presetId);
    for (const th of ths) {
      delete s.evals?.[th];
      delete s.soloAI?.[th];
    }
    for (const k of Object.keys(s.rerollAI || {})) if (msgs.has(k.split(":")[0])) delete s.rerollAI[k];
    s.ignored = (s.ignored || []).filter((k) => !msgs.has(k.split(":")[0]));
    if (s.todos?.[presetId]) s.todos[presetId] = s.todos[presetId].filter((t) => !t.done).map((t) => ({ ...t, from: null }));
    const rec2 = s.presets[presetId];
    if (rec2) {
      rec2.versions = [];
      rec2.lastSig = "";
      rec2.baseline = null;
      rec2.resetAt = Date.now();
    }
    gcBlobs();
    save();
    await snapshot(presetId).catch(() => {
    });
  }
  function forgetMessages(msgIds) {
    const s = getSettings();
    const ids = new Set(msgIds);
    const before = s.samples.length;
    s.samples = s.samples.filter((x) => !ids.has(x.msgId));
    for (const pid of Object.keys(s.todos || {})) for (const t of s.todos[pid]) if (t.from && !s.samples.some((x) => x.id === t.from)) t.from = null;
    if (s.samples.length !== before) save();
    return before - s.samples.length;
  }
  function forgetChat(chatId) {
    const s = getSettings();
    return forgetMessages(s.samples.filter((x) => x.chatId === chatId).map((x) => x.msgId));
  }
  async function reconcileMessage(chatId, msgId) {
    const s = getSettings();
    const mine = s.samples.filter((x) => x.msgId === msgId);
    if (!mine.length) return 0;
    const all = await api(`/api/chats/${encodeURIComponent(chatId)}/messages`);
    const rows = Array.isArray(all) ? all : all?.messages || all?.items || null;
    /* 목록을 제대로 못 받았으면(빈 응답·오류) 지우지 않아요 */
    if (!Array.isArray(rows) || !rows.length) return 0;
    const msg = rows.find((m) => m.id === msgId);
    if (!msg) return forgetMessages([msgId]);
    let sw = [];
    try {
      sw = await getSwipes(chatId, msgId);
    } catch {
      return 0;
    }
    const alive = new Set((sw.length ? sw.map((w) => w.content) : [msg.content]).map((t) => hashText(String(t || ""))));
    const before = s.samples.length;
    s.samples = s.samples.filter((x) => x.msgId !== msgId || alive.has(x.th));
    if (s.samples.length !== before) save();
    return before - s.samples.length;
  }
  async function reconcileChat(chatId) {
    const s = getSettings();
    const mine = new Set(s.samples.filter((x) => x.chatId === chatId).map((x) => x.msgId));
    if (!mine.size) return 0;
    const all = await api(`/api/chats/${encodeURIComponent(chatId)}/messages`);
    const list = Array.isArray(all) ? all : all?.messages || all?.items || null;
    if (!Array.isArray(list) || !list.length) return 0;
    const have = new Set(list.map((m) => m.id));
    return forgetMessages([...mine].filter((id) => !have.has(id)));
  }
  function forgetReply(msgId, th) {
    const s = getSettings();
    s.samples = s.samples.filter((x) => !(x.msgId === msgId && x.th === th));
    save();
  }
  function refreshMarinaraChat() {
    const qc = globalThis.__MARINARA_HOST__?.queryClient;
    try {
      qc?.invalidateQueries({ predicate: (q) => /chat|connection|preset|prompt/i.test(String(q?.queryKey?.[0] ?? "")) });
    } catch {
      try {
        qc?.invalidateQueries({ queryKey: ["chats"] });
        qc?.invalidateQueries({ queryKey: ["connections"] });
      } catch {
      }
    }
  }
  // ⏸ 실험 끔: 꺼 둔 동안 나온 답변·리롤은 기록하지 않아요(다시 켠 뒤에도 안 들어와요).
  var labOff = () => !!getSettings().labOff;
  function offAt(t) {
    for (const [a, b] of getSettings().labPauses || []) if (t >= a && (b == null || t < b)) return true;
    return false;
  }
  function setLabOff(off) {
    const s = getSettings();
    if (!!s.labOff === !!off) return;
    s.labPauses = Array.isArray(s.labPauses) ? s.labPauses : [];
    if (off) s.labPauses.push([Date.now(), null]);
    else { const last = s.labPauses[s.labPauses.length - 1]; if (last && last[1] == null) last[1] = Date.now(); }
    if (s.labPauses.length > 60) s.labPauses.splice(0, s.labPauses.length - 60);
    s.labOff = !!off;
    save();
  }
  var MAX_SAMPLES = 500;
  function addSample({ presetId, versionId, chatId, msgId, text, source = "chat", swipe = null, at = null }) {
    const s = getSettings();
    const m = measure(text);
    if (!m) return null;
    const th = hashText(text);
    const dup = s.samples.find((x2) => x2.th === th && x2.msgId === msgId);
    if (dup) return dup;
    const x = { id: newId("r"), presetId, versionId, chatId, msgId, swipe, th, at: at || Date.now(), source, m, ex: String(text).slice(0, 1200), stars: 0, note: "" };
    s.samples.push(x);
    if (at) s.samples.sort((a, b) => a.at - b.at);
    if (s.samples.length > MAX_SAMPLES) s.samples.splice(0, s.samples.length - MAX_SAMPLES);
    save();
    return x;
  }
  /* 같은 리롤 칸의 글이 바뀐 경우(실리에서 편집·이어쓰기): 새 답변으로 하나 더 쌓지 않고 그 기록을 고쳐요(별점·메모는 그대로) */
  function replaceStale(msgId, swipe, text, alive) {
    if (swipe == null) return null;
    const s = getSettings();
    const th = hashText(text);
    if (s.samples.some((x2) => x2.msgId === msgId && x2.th === th)) return null;
    const old = s.samples.find((x2) => x2.msgId === msgId && x2.source === "chat" && Number(x2.swipe) === Number(swipe) && !alive.has(x2.th));
    if (!old) return null;
    const m = measure(text);
    if (!m) return null;
    old.th = th;
    old.m = m;
    old.ex = String(text).slice(0, 1200);
    delete old.eval;
    if (state.full) delete state.full[old.id];
    save();
    return old;
  }
  async function refreshEdited(chatId, index) {
    const rows = await api(`/api/chats/${encodeURIComponent(chatId)}/messages`);
    const list = Array.isArray(rows) ? rows : rows?.messages || rows?.items || [];
    const row = list.find((m) => Number(m.index) === index);
    if (!row || row.role !== "assistant") return 0;
    if (!getSettings().samples.some((x) => x.msgId === row.id)) return 0;
    const sw = await getSwipes(chatId, row.id);
    const alive = new Set((sw.length ? sw.map((w) => w.content) : [row.content]).map((t) => hashText(String(t || ""))));
    return replaceStale(row.id, Number(row.activeSwipeIndex) || 0, String(row.content || ""), alive) ? 1 : 0;
  }
  var samplesOf = (versionId) => getSettings().samples.filter((x) => x.versionId === versionId && x.source === "chat");
  var sampleByText = (msgId, text) => {
    const th = hashText(text);
    return getSettings().samples.find((x) => x.th === th && (!msgId || x.msgId === msgId)) || null;
  };
  async function saveBlock(presetId, sid, { content, enabled, name, role }, note) {
    await snapshot(presetId);
    const patch = {};
    if (content !== void 0) patch.content = content;
    if (enabled !== void 0) patch.enabled = enabled;
    if (name !== void 0) patch.name = name;
    if (role !== void 0) patch.role = role;
    await api(`/api/prompts/${encodeURIComponent(presetId)}/sections/${encodeURIComponent(sid)}`, { method: "PATCH", body: patch });
    refreshMarinara();
    return snapshot(presetId, { reason: "edit", note });
  }
  async function lastAssistantOf(chatId) {
    return lastAssistant(chatId);
  }
  function refreshMarinara() {
    try {
      globalThis.__MARINARA_HOST__?.queryClient?.invalidateQueries({ queryKey: ["presets"] });
    } catch {
    }
  }
  async function patchBlock(presetId, sid, patch) {
    await api(`/api/prompts/${encodeURIComponent(presetId)}/sections/${encodeURIComponent(sid)}`, { method: "PATCH", body: patch });
    refreshMarinara();
  }
  var AUTHOR_RE = /(작가|문체|필체|스타일|style|prose)[^\n]{0,40}(모방|따라|처럼|흉내|닮게|재현|imitat|emulat|mimic|in the style)|(in the style of|write like|문체로|풍으로)/i;
  function authorLines(sections) {
    const out = [];
    for (const x of sections || []) {
      if (!x.en || x.marker) continue;
      for (const line of String(x.content).split(/\n+/)) if (AUTHOR_RE.test(line)) out.push(line.trim().slice(0, 300));
    }
    return out.slice(0, 6);
  }
  async function characterCard(chatId) {
    try {
      const chat = await api(`/api/chats/${encodeURIComponent(chatId)}`);
      const ids = Array.isArray(chat?.characterIds) ? chat.characterIds : parse(chat?.characterIds, []);
      const cards = [];
      for (const id of ids.slice(0, 2)) {
        const c = await api(`/api/characters/${encodeURIComponent(id)}`);
        const d = parse(c?.data, c?.data || {});
        cards.push(`이름: ${d.name || ""}
설명: ${String(d.description || "").slice(0, 2500)}
성격: ${String(d.personality || "").slice(0, 1200)}`);
      }
      return cards.join("\n\n");
    } catch {
      return "";
    }
  }
  async function evaluateReply(chatId, text, presetId) {
    const s = getSettings();
    const th = hashText(text);
    if (s.evals?.[th]) return s.evals[th];
    const [card, secs] = await Promise.all([characterCard(chatId), presetId ? readPreset(presetId).then((r) => r.sections).catch(() => []) : []]);
    const author = authorLines(secs);
    const sys = '너는 한국어 롤플레이 답변을 읽고 평가하는 편집자다. 반드시 JSON 하나만 출력한다. 형식: {"mood":"분위기 키워드 2~3개, 쉼표로","moodNote":"분위기 한 줄 설명","char":0~100 정수,"charNote":"캐릭터 카드와 맞는 점/어긋난 점 한 줄","author":"따라 하라는 작가 이름 또는 null","authorScore":0~100 정수 또는 null,"authorNote":"그 작가 문체와 닮은 점/다른 점 한 줄 또는 null"}. char는 캐릭터 카드의 성격·말투·설정과 답변 속 그 캐릭터가 얼마나 일치하는지다. 작가 지시가 없으면 author, authorScore, authorNote는 null. 점수는 후하게 주지 말고 근거로 판단해.';
    const user = `[캐릭터 카드]
${card || "(없음)"}

[프롬프트의 작가 문체 지시]
${author.length ? author.join("\n") : "(없음)"}

[답변]
${String(text).slice(0, 4e3)}`;
    const raw = await askAI(sys, user, 600);
    let j = null;
    try {
      j = JSON.parse((raw.match(/\{[\s\S]*\}/) || [""])[0]);
    } catch {
      j = null;
    }
    if (!j) throw new Error("AI 평가를 읽지 못했어요. 다시 눌러 주세요.");
    const num = (v) => Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Math.round(Number(v)))) : null;
    const ev = { mood: String(j.mood || "").slice(0, 40), moodNote: String(j.moodNote || "").slice(0, 160), char: num(j.char), charNote: String(j.charNote || "").slice(0, 200), author: j.author ? String(j.author).slice(0, 40) : null, authorScore: author.length ? num(j.authorScore) : null, authorNote: j.authorNote ? String(j.authorNote).slice(0, 200) : "", at: Date.now() };
    s.evals = s.evals || {};
    s.evals[th] = ev;
    const keys = Object.keys(s.evals);
    if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete s.evals[k];
    save();
    return ev;
  }
  var evalOf = (text) => getSettings().evals?.[hashText(text)] || null;
  async function lastAssistant(chatId) {
    const rows = await api(`/api/chats/${encodeURIComponent(chatId)}/messages?limit=6`);
    const list = Array.isArray(rows) ? rows : rows?.messages || rows?.items || [];
    for (let i = list.length - 1; i >= 0; i--) if (list[i].role === "assistant" && String(list[i].content || "").trim()) return list[i];
    return null;
  }
  var pending = /* @__PURE__ */ new Map();
  var overrideWarned = /* @__PURE__ */ new Set();
  function warnOverride(chatId, info) {
    if (!info || info.source !== "connection" || !info.chatPresetId || info.chatPresetId === info.id) return;
    const key = `${chatId}|${info.conn?.id}|${info.id}`;
    if (overrideWarned.has(key)) return;
    overrideWarned.add(key);
    const nameOf = (id) => (presetCache.list || []).find((p) => p.id === id)?.name || "다른 프리셋";
    toastr.warning(`이 채팅의 모델(연결 「${esc(info.conn?.name || info.conn?.model || "연결")}」)에 프리셋 「${esc(nameOf(info.id))}」이 지정돼 있어서, 롤플에선 채팅 프리셋 「${esc(nameOf(info.chatPresetId))}」 대신 그게 쓰여요. 답변 기록도 「${esc(nameOf(info.id))}」 쪽에 쌓여요.<br><small>랩에서 프리셋을 다시 고르면 연결 프리셋도 바꿀지 물어봐요.</small>`, APP, { escapeHtml: false, timeOut: 9e3 });
  }
  function snapshotForChat(chatId) {
    const p = (async () => {
      const info = await presetInfoForChat(chatId);
      const presetId = info?.id;
      if (!presetId) return null;
      const rec2 = presetRec(presetId);
      if (rec2 && rec2.tracked === false) {
        console.info(LOG, "기록 안 하는 프리셋으로 답했어요", presetId);
        return null;
      }
      warnOverride(chatId, info);
      return { presetId, v: await snapshot(presetId, { chatId }) };
    })();
    p.catch(() => {
    });
    return p;
  }
  var guarding = /* @__PURE__ */ new Map();
  function guardPreset(chatId, { reason = "generate" } = {}) {
    if (!chatId) return Promise.resolve();
    if (guarding.has(chatId)) return guarding.get(chatId);
    const check = async (round) => {
      const s = getSettings();
      const info = await presetInfoForChat(chatId);
      const list = presetCache.list || await listPresets();
      const has = (id) => !!id && list.some((x) => x.id === id);
      const nameOf = (id) => list.find((x) => x.id === id)?.name || "이름 없는 프리셋";
      const chat = await api(`/api/chats/${encodeURIComponent(chatId)}`);
      const chosen = has(chat?.promptPresetId) ? chat.promptPresetId : null;
      s.keepConnPreset = Array.isArray(s.keepConnPreset) ? s.keepConnPreset : [];
      const remember = (key) => {
        s.keepConnPreset = [...s.keepConnPreset.filter((k) => k !== key), key].slice(-100);
        save();
      };
      // 1) 채팅 프리셋은 골라 뒀는데, 채팅의 모델(연결)에 걸린 다른 프리셋이 먼저 쓰이는 경우
      if (info?.source === "connection" && chosen && chosen !== info.id && info.conn) {
        const key = `${chatId}|${info.conn.id}|${info.id}|${chosen}`;
        if (s.keepConnPreset.includes(key)) return;
        const connName = info.conn.name || info.conn.model || "연결";
        const ok = await Popup.show.confirm("모델에 걸린 프리셋이 먼저 쓰여요", `${reason === "model" ? "방금 바꾼 모델" : "이 채팅의 모델"}(연결 「${esc(connName)}」)에 프리셋 「${esc(nameOf(info.id))}」이 걸려 있어요. 롤플에선 그게 먼저 쓰여서, 랩에서 고른 「${esc(nameOf(chosen))}」 프리셋은 안 들어가요.<br><br>연결 프리셋도 「${esc(nameOf(chosen))}」 프리셋으로 바꿀까요?<br><small>이 연결을 쓰는 다른 롤플 채팅에도 같이 적용돼요. 「그대로」를 고르면 이 조합은 다시 묻지 않아요.</small>`, { okButton: "바꾸기", cancelButton: "그대로" });
        if (ok === POPUP_RESULT.AFFIRMATIVE) {
          await applyPresetToConnection(info.conn.id, chosen);
          appliedConn.set(chatId, info.conn.id);
          toastr.success(`연결 프리셋도 「${nameOf(chosen)}」 프리셋으로 바꿨어요.`, APP, { timeOut: 2500 });
        } else remember(key);
        return;
      }
      // 2) 쓸 프리셋이 하나도 없는 경우: 프롬프트 없이 나가요
      if (!info && has(cur())) {
        const key = `${chatId}|none|${cur()}`;
        if (s.keepConnPreset.includes(key)) return;
        const ok = await Popup.show.confirm("이 채팅엔 프리셋이 없어요", `지금 채팅엔 실리가 쓸 프롬프트 프리셋이 없어서, 프롬프트 없이 보내져요.<br><br>랩에서 보던 「${esc(nameOf(cur()))}」 프리셋을 이 채팅에 쓸까요?<br><small>「그대로」를 고르면 이 채팅에선 다시 묻지 않아요.</small>`, { okButton: "쓰기", cancelButton: "그대로" });
        if (ok === POPUP_RESULT.AFFIRMATIVE) {
          await applyPresetToChat(chatId, cur());
          appliedPreset.set(chatId, cur());
          toastr.success(`이 채팅에 「${nameOf(cur())}」 프리셋을 걸었어요.`, APP, { timeOut: 2500 });
          // 채팅에 건 뒤에도 연결 프리셋이 가로막는지 한 번 더 봐요
          if (!round) await check(1);
        } else remember(key);
      }
    };
    const p = check(0).catch((err) => console.warn(LOG, "preset guard", err)).finally(() => guarding.delete(chatId));
    guarding.set(chatId, p);
    return p;
  }
  var guardedInits = /* @__PURE__ */ new WeakSet();
  function markSending(chatId) {
    pending.set(chatId, snapshotForChat(chatId));
  }
  async function trackReply(chatId) {
    const sent = pending.get(chatId);
    pending.delete(chatId);
    if (labOff()) {
      diag("실험 끔 상태라 기록 안 함");
      return null;
    }
    let got = sent && await sent.catch((err) => (diag(`보낼 때 프리셋 읽기 실패: ${err?.message || err}`), null));
    if (!got) {
      try {
        got = await snapshotForChat(chatId);
      } catch (err) {
        diag(`프리셋 읽기 실패: ${err?.message || err}`);
        got = null;
      }
    }
    if (!got) {
      diag("이 채팅의 프리셋을 못 찾아서 바로 기록 못 함 → 다시 훑기로 넘김");
      await syncReplies(chatId, 1).catch(() => 0);
      return null;
    }
    const { presetId, v } = got;
    let msg = null;
    for (let i = 0; i < 8; i++) {
      msg = await lastAssistant(chatId);
      if (msg && !getSettings().samples.some((x2) => x2.msgId === msg.id && x2.th === hashText(msg.content))) break;
      msg = null;
      await sleep(1500);
    }
    if (!msg) {
      diag("새 답변을 12초 안에 못 찾음 → 다시 훑기로 넘김");
      await syncReplies(chatId, 1).catch(() => 0);
      return null;
    }
    let x = null;
    try {
      const sw = await getSwipes(chatId, msg.id);
      const alive = new Set((sw.length ? sw.map((w) => w.content) : [msg.content]).map((t) => hashText(String(t || ""))));
      x = replaceStale(msg.id, Number(msg.activeSwipeIndex) || 0, msg.content, alive);
    } catch {
    }
    if (!x) x = addSample({ presetId, versionId: v.id, chatId, msgId: msg.id, text: msg.content, swipe: Number(msg.activeSwipeIndex) || 0 });
    await syncReplies(chatId, 1).catch(() => 0);
    if (x && getSettings().autoEval) evaluateReply(chatId, msg.content, presetId).catch((err) => console.warn(LOG, "eval", err));
    return x;
  }
  var syncing = /* @__PURE__ */ new Map();
  function syncReplies(chatId, count = 3) {
    if (!chatId) return Promise.resolve(0);
    if (syncing.has(chatId)) return syncing.get(chatId);
    const p = (async () => {
      const s = getSettings();
      if (s.labOff) return 0;
      let presetId = null;
      try {
        presetId = await presetForChat(chatId);
      } catch (err) {
        diag(`다시 훑기: 프리셋 확인 실패(${err?.message || err}) → 랩에서 보던 프리셋으로 봐요`);
      }
      if (!presetId) presetId = cur();
      const why = {};
      const skip = (k) => {
        why[k] = (why[k] || 0) + 1;
      };
      const rows = await api(`/api/chats/${encodeURIComponent(chatId)}/messages?limit=12`);
      const list = (Array.isArray(rows) ? rows : rows?.messages || rows?.items || []).filter((m) => m.role === "assistant" && String(m.content || "").trim()).slice(-count);
      let n = 0;
      for (const m of list) {
        let sw = [];
        try {
          sw = await getSwipes(chatId, m.id);
        } catch {
          sw = [];
        }
        if (!sw.length) sw = [{ index: Number(m.activeSwipeIndex) || 0, content: m.content, createdAt: m.createdAt }];
        const known = s.samples.filter((x) => x.msgId === m.id);
        const alive = new Set(sw.map((w) => hashText(String(w.content || ""))));
        for (const w of sw) {
          const text = String(w.content || "");
          if (!text.trim()) continue;
          const th = hashText(text);
          if (known.some((x) => x.th === th)) continue;
          if (replaceStale(m.id, Number(w.index) || 0, text, alive)) { n++; continue; }
          if ((s.ignored || []).includes(`${m.id}:${th}`)) { skip("지운 답변"); continue; }
          const pid = known[known.length - 1]?.presetId || presetId;
          const vs = presetRec(pid)?.versions || [];
          if (!vs.length) { skip("버전 기록 없음"); continue; }
          const t = serverTime(w.createdAt || m.createdAt) || Date.now();
          if (t < (presetRec(pid)?.resetAt || 0)) { skip("새 실험 이전"); continue; }
          if (offAt(t)) { skip("실험 끈 동안"); continue; }
          let v = null;
          for (const x of vs) if (x.at <= t + 5e3) v = x;
          /* 시계가 조금 어긋나 첫 버전보다 살짝 앞서 찍힌 답변은 첫 버전으로 봐요 */
          if (!v && vs[0].at - t < 6e5) v = vs[0];
          if (!v) { skip("기록 시작 전 답변"); continue; }
          if (addSample({ presetId: pid, versionId: v.id, chatId, msgId: m.id, text, swipe: Number(w.index) || 0, at: t })) n++;
        }
      }
      const ws = Object.entries(why).map(([k, c]) => `${k} ${c}`).join(", ");
      if (n || ws) diag(`다시 훑기: 새로 ${n}개 기록${ws ? ` · 건너뜀(${ws})` : ""}`);
      return n;
    })().catch((err) => {
      diag(`다시 훑기 실패: ${err?.message || err}`);
      throw err;
    }).finally(() => syncing.delete(chatId));
    syncing.set(chatId, p);
    return p;
  }
  async function pickConnection(chatId) {
    const s = getSettings();
    const list = await connections();
    if (s.aiConnection && list.find((c) => c.id === s.aiConnection)) return s.aiConnection;
    if (chatId) {
      try {
        const chat = await api(`/api/chats/${encodeURIComponent(chatId)}`);
        if (chat?.connectionId && list.find((c) => c.id === chat.connectionId)) return chat.connectionId;
      } catch {
      }
    }
    return list.find((c) => String(c.isDefault) === "true")?.id || list[0]?.id || null;
  }
  var aiSignal = null;
  function setAISignal(sig) {
    aiSignal = sig || null;
  }
  async function generate(connectionId, messages, parameters = {}) {
    if (!connectionId) throw new Error("쓸 수 있는 연결(Connection)이 없어요.");
    if (aiSignal?.aborted) throw new DOMException("cancelled", "AbortError");
    const r = await apiRaw("/api/generate/raw", { method: "POST", body: { connectionId, messages, parameters, streaming: false }, signal: aiSignal || void 0 });
    let body = null;
    try {
      body = await r.json();
    } catch {
      body = null;
    }
    if (!r.ok || body?.error) throw new Error(body?.error || `생성 실패 (${r.status})`);
    return String(body?.content ?? "");
  }
  async function askAI(system, user, maxTokens = 1400) {
    const id = await pickConnection(activeChatId());
    return generate(id, [{ role: "system", content: system }, { role: "user", content: user }], { maxTokens });
  }

  // src/app.js
  var TABS = [["edit", "✏️", "편집"], ["replies", "⭐", "답변"], ["reroll", "🔍", "리롤 분석"], ["solo", "📄", "지문 분석"], ["versions", "🕘", "버전"]];
  var REASON = { auto: "자동", manual: "직접 저장", edit: "편집", restore: "복원", "before-restore": "복원 전", marinara: "실리에서 수정" };
  var btn = (act, label, cls = "", extra = "") => `<button type="button" class="kpl-b ${cls}" data-act="${act}" ${extra}>${label}</button>`;
  var presetList = null;
  var cur = () => getSettings().current;
  var rec = () => cur() ? presetRec(cur()) : null;
  var versions = (pid = cur()) => pid ? presetRec(pid)?.versions || [] : [];
  var pName = (pid) => presetRec(pid)?.name || (presetList || []).find((p) => p.id === pid)?.name || "(지운 프리셋)";
  var vLabel = (v) => v ? `v${v.no}` : "–";
  var stars = (n, id) => `<span class="kpl-stars" data-id="${esc(id)}">${[1, 2, 3, 4, 5].map((k) => `<button type="button" data-act="star" data-id="${esc(id)}" data-v="${k}" class="${k <= n ? "on" : ""}" aria-label="${k}점">★</button>`).join("")}</span>`;
  var evalChips = (ev) => ev ? `<span class="kpl-chip mood" title="${esc(ev.moodNote)}">🎭 ${esc(ev.mood || "–")}</span>${ev.char !== null ? `<span class="kpl-chip pct ${ev.char >= 80 ? "hi" : ev.char < 60 ? "lo" : ""}" title="${esc(ev.charNote)}">🧬 캐릭터 ${ev.char}%</span>` : ""}${ev.authorScore !== null && ev.authorScore !== void 0 ? `<span class="kpl-chip pct ${ev.authorScore >= 80 ? "hi" : ev.authorScore < 60 ? "lo" : ""}" title="${esc(ev.authorNote)}">✍️ ${esc(ev.author || "작가")} ${ev.authorScore}%</span>` : ""}` : "";
  function evalDetail(ev) {
    if (!ev) return "";
    return `<div class="kpl-eval"><div><b>🎭 분위기</b> ${esc(ev.mood)}<small>${esc(ev.moodNote)}</small></div>${ev.char !== null ? `<div><b>🧬 캐릭터 일치 ${ev.char}%</b><small>${esc(ev.charNote)}</small></div>` : ""}${ev.authorScore !== null && ev.authorScore !== void 0 ? `<div><b>✍️ ${esc(ev.author || "작가")} 문체 ${ev.authorScore}%</b><small>${esc(ev.authorNote)}</small></div>` : "<div><small>프롬프트에 작가 문체를 따라 하라는 지시가 없어서 문체 유사도는 안 쟀어요.</small></div>"}<span class="kpl-chip ai">AI 평가 · 참고용</span></div>`;
  }
  var injLabel = (v) => {
    const [p, d] = String(v || "").split("|");
    return p === "ordered" || !p ? "순서대로" : `채팅 끝에서 ${d || 0}번째`;
  };
  var valLabel = (v) => v === true ? "켬" : v === false ? "끔" : typeof v === "string" ? `「${cut(v, 30)}」` : String(v);
  var paramName = (k) => PARAM_NAME[k] || k;
  function logChips(l) {
    if (!l) return "";
    if (l.first) return '<span class="kpl-chip">처음 기록</span>';
    if (isEmptyLog(l)) return '<span class="kpl-chip">변화 없음</span>';
    const c = [];
    if (l.preset) c.push(`<span class="kpl-chip preset">🗂️ 프리셋 → ${esc(cut(l.preset.to, 14))}</span>`);
    for (const x of l.modified.slice(0, 3)) c.push(`<span class="kpl-chip mod">✎ ${esc(cut(x.name, 14))}</span>`);
    if (l.modified.length > 3) c.push(`<span class="kpl-chip mod">✎ +${l.modified.length - 3}</span>`);
    for (const x of l.toggled.slice(0, 3)) c.push(`<span class="kpl-chip">${x.en ? "⏻ 켬" : "⏻ 끔"} ${esc(cut(x.name, 12))}</span>`);
    if (l.added.length) c.push(`<span class="kpl-chip add">＋${l.added.length}</span>`);
    if (l.removed.length) c.push(`<span class="kpl-chip del">－${l.removed.length}</span>`);
    if (l.renamed.length) c.push(`<span class="kpl-chip">이름 ${l.renamed.length}</span>`);
    if ((l.roles || []).length) c.push(`<span class="kpl-chip">역할 ${l.roles.length}</span>`);
    if (l.moved) c.push('<span class="kpl-chip">↕ 순서</span>');
    for (const x of (l.groups || []).slice(0, 2)) c.push(`<span class="kpl-chip">📁 ${x.en ? "켬" : "끔"} ${esc(cut(x.name, 12))}</span>`);
    for (const x of (l.choices || []).slice(0, 2)) c.push(`<span class="kpl-chip mod">🔀 ${esc(cut(x.to, 14))}</span>`);
    if ((l.choices || []).length > 2) c.push(`<span class="kpl-chip mod">🔀 +${l.choices.length - 2}</span>`);
    if ((l.params || []).length) c.push(`<span class="kpl-chip">🎛️ ${esc((l.params || []).map((x) => paramName(x.k)).slice(0, 2).join(", "))}${l.params.length > 2 ? ` +${l.params.length - 2}` : ""}</span>`);
    if ((l.inj || []).length) c.push(`<span class="kpl-chip">📍 위치 ${l.inj.length}</span>`);
    if (l.model) c.push(`<span class="kpl-chip mod">🤖 ${esc(cut(l.model.to, 16))}</span>`);
    if (l.wrap) c.push('<span class="kpl-chip">포장 형식</span>');
    for (const x of (l.cards || []).slice(0, 2)) c.push(`<span class="kpl-chip mod">🃏 ${esc(cut(x.name, 12))} 카드</span>`);
    if (l.persona) c.push(`<span class="kpl-chip mod">🙋 ${l.persona.edit ? "페르소나 수정" : `페르소나 → ${esc(cut(l.persona.to, 12))}`}</span>`);
    return c.join("");
  }
  function logDetail(l) {
    if (!l) return "";
    if (l.first) return '<p class="kpl-hint">처음 기록한 버전이라 비교할 이전 버전이 없어요.</p>';
    if (isEmptyLog(l)) return '<p class="kpl-hint">블록 내용은 그대로예요.</p>';
    const row = (cls, h, b = "") => `<li class="${cls}"><b>${h}</b>${b}</li>`;
    const out = [];
    if (l.preset) out.push(row("mod", "🗂️ 프리셋을 바꿨어요", `<div class="kpl-kv"><del>${esc(l.preset.from)}</del> → <ins>${esc(l.preset.to)}</ins></div><small>아래는 두 프리셋에서 이름이 같은 블록끼리 맞춰 본 차이예요.</small>`));
    for (const x of l.modified) {
      const body = x.hFrom && x.hTo && (blob(x.hFrom) || blob(x.hTo)) ? hunksHtml(blob(x.hFrom), blob(x.hTo)) : (x.snip || []).map((s) => `<div class="kpl-hk">${s.del ? `<div class="old"><span>전</span><p>…${esc(s.before)}<del>${esc(cut(s.del, 140))}</del>${esc(s.after)}…</p></div>` : ""}${s.add ? `<div class="new"><span>후</span><p>…${esc(s.before)}<ins>${esc(cut(s.add, 140))}</ins>${esc(s.after)}…</p></div>` : ""}</div>`).join("");
      out.push(row("mod", `✎ ${esc(x.name)}`, `${body}`));
    }
    for (const x of l.toggled) out.push(row("", `${x.en ? "켬" : "끔"} · ${esc(x.name)}`));
    const names = (xs) => xs.map((x) => esc(x.name)).join(" · ");
    if (l.added.length > 2) out.push(row("add", `${l.preset ? "새 프리셋에만 있는" : "추가된"} 블록 ${l.added.length}개`, `<small class="kpl-names">${names(l.added)}</small>`));
    else for (const x of l.added) out.push(row("add", `추가 · ${esc(x.name)}`, ` <small>${x.words}어절</small>`));
    if (l.removed.length > 2) out.push(row("del", `${l.preset ? "이전 프리셋에만 있던" : "삭제된"} 블록 ${l.removed.length}개`, `<small class="kpl-names">${names(l.removed)}</small>`));
    else for (const x of l.removed) out.push(row("del", `삭제 · ${esc(x.name)}`));
    for (const x of l.renamed) out.push(row("", `이름 · ${esc(x.from)} → ${esc(x.to)}`));
    for (const x of l.roles || []) out.push(row("", `역할 · ${esc(x.name)} · ${ROLE_LABEL[x.from] || x.from} → ${ROLE_LABEL[x.to] || x.to}`));
    if (l.moved) out.push(row("", "블록 순서 바뀜"));
    for (const x of l.groups || []) out.push(row("", `📁 그룹 ${x.en ? "켬" : "끔"} · ${esc(x.name)}`, " <small>안에 든 블록이 전부 같이 켜지고 꺼져요</small>"));
    for (const x of l.choices || []) out.push(row("mod", `🔀 선택지 · ${esc(x.q)}`, `<div class="kpl-kv"><del>${esc(x.from)}</del> → <ins>${esc(x.to)}</ins></div>`));
    for (const x of l.params || []) out.push(row("", `🎛️ ${esc(paramName(x.k))}`, `<div class="kpl-kv"><del>${esc(valLabel(x.from))}</del> → <ins>${esc(valLabel(x.to))}</ins></div>`));
    for (const x of l.inj || []) out.push(row("", `📍 넣는 위치 · ${esc(x.name)}`, `<div class="kpl-kv"><del>${esc(injLabel(x.from))}</del> → <ins>${esc(injLabel(x.to))}</ins></div>`));
    if (l.model) out.push(row("mod", "🤖 모델", `<div class="kpl-kv"><del>${esc(l.model.from)}</del> → <ins>${esc(l.model.to)}</ins></div>`));
    if (l.wrap) out.push(row("", "포장 형식", `<div class="kpl-kv"><del>${esc(l.wrap.from)}</del> → <ins>${esc(l.wrap.to)}</ins></div>`));
    for (const x of l.cards || []) out.push(row("mod", `🃏 캐릭터 카드 수정 · ${esc(x.name)}`, " <small>설명·성격·시나리오·예시 대화 중 뭔가 바뀌었어요</small>"));
    if (l.persona) out.push(row("mod", l.persona.edit ? `🙋 페르소나 수정 · ${esc(l.persona.to)}` : "🙋 페르소나 바꿈", l.persona.edit ? "" : `<div class="kpl-kv"><del>${esc(l.persona.from)}</del> → <ins>${esc(l.persona.to)}</ins></div>`));
    return `<ul class="kpl-log">${out.join("")}</ul>`;
  }
  function hunksHtml(a, b) {
    const hs = sentenceHunks(a, b);
    if (!hs.some((h) => h.kind === "change")) return '<p class="kpl-hint">글은 그대로예요.</p>';
    const out = [];
    hs.forEach((h, i) => {
      if (h.kind === "same") {
        const sents = h.text.match(/[^.!?。！？\n]*(?:[.!?。！？]+["”’'」』)\]]*|\n|$)\s*/g)?.filter((x) => x.trim()) || [];
        const first = i === 0;
        const last = i === hs.length - 1;
        if (sents.length <= 2) {
          out.push(`<div class="kpl-ctx">${esc(h.text.trim())}</div>`);
          return;
        }
        if (!first) out.push(`<div class="kpl-ctx">${esc(sents[0].trim())}</div>`);
        out.push(`<div class="kpl-gap">⋯ 그대로 ${sents.length - (first ? 0 : 1) - (last ? 0 : 1)}문장 ⋯</div>`);
        if (!last) out.push(`<div class="kpl-ctx">${esc(sents[sents.length - 1].trim())}</div>`);
        return;
      }
      const bt = h.before.join("").trim();
      const at = h.after.join("").trim();
      const parts = diffTokens(bt, at);
      const oldHtml = parts.filter((p) => p.op !== "+").map((p) => p.op === "-" ? `<del>${esc(p.t)}</del>` : esc(p.t)).join("");
      const newHtml = parts.filter((p) => p.op !== "-").map((p) => p.op === "+" ? `<ins>${esc(p.t)}</ins>` : esc(p.t)).join("");
      out.push(`<div class="kpl-hk">${bt ? `<div class="old"><span>전</span><p>${oldHtml}</p></div>` : ""}${at ? `<div class="new"><span>후</span><p>${newHtml}</p></div>` : ""}${!bt ? "<em>새로 넣음</em>" : !at ? "<em>지움</em>" : ""}</div>`);
    });
    return `<div class="kpl-hunks">${out.join("")}</div>`;
  }
  function presetBar() {
    const list = presetList || [];
    return `<div class="kpl-pbar"><select data-sel="preset">${cur() ? "" : '<option value="">프리셋 고르기</option>'}${list.map((p) => `<option value="${esc(p.id)}" ${cur() === p.id ? "selected" : ""}>${esc(p.name)}${p.isDefault ? " (기본)" : ""}</option>`).join("")}</select>${btn("preset-chat", "실리에서 쓰는 것", "sm")}${cur() ? `<button type="button" class="kpl-rdel kpl-pdel" data-act="del-preset" title="이 프리셋 삭제" aria-label="프리셋 삭제">🗑️</button>` : ""}</div>`;
  }
  var todos = (pid = cur()) => {
    var _a;
    const s = getSettings();
    s.todos = s.todos || {};
    return (_a = s.todos)[pid] || (_a[pid] = []);
  };
  var todoInput = (scope, ph) => `<div class="kpl-todo-add" data-todo-scope="${esc(scope)}"><input type="text" data-todo-in="${esc(scope)}" value="${esc(state.todoText?.[scope] || "")}" placeholder="${ph}">${scope === "all" ? `<select data-todo-blk>${['<option value="">블록 안 정함</option>', ...(state.secs || []).filter((x) => !x.marker).map((x) => `<option value="${esc(x.sid)}" ${state.todoBlk === x.sid ? "selected" : ""}>${esc(cut(x.name, 14))}</option>`)].join("")}</select>` : ""}${btn("todo-add", "추가", "sm")}</div>`;
  function todoItem(t, showBlock) {
    const x = t.sid ? state.secs?.find((y) => y.sid === t.sid) : null;
    return `<li class="${t.done ? "done" : ""}"><button type="button" class="kpl-ck sm ${t.done ? "on" : ""}" data-act="todo-done" data-id="${t.id}">${t.done ? "✓" : ""}</button><span>${esc(t.text)}${showBlock && x ? ` <button type="button" class="kpl-chip" data-act="open-block" data-id="${esc(x.sid)}">${esc(cut(x.name, 12))}</button>` : ""}</span><button type="button" class="kpl-x" data-act="todo-del" data-id="${t.id}" aria-label="지우기">✕</button></li>`;
  }
  function todoPanel() {
    const list = todos();
    const open = list.filter((t) => !t.done).length;
    return `<details class="kpl-todo" ${state.todoOpen ?? list.length ? "open" : ""} data-todo-panel><summary>🔖 다음에 고칠 것 ${list.length ? `<b>${open}</b>${list.length - open ? ` <small>· 해결 ${list.length - open}</small>` : ""}` : "<small>문제라고 느낀 걸 고치기 전에 적어 둬요</small>"}</summary>
        ${list.length ? `<ul class="kpl-todos">${list.map((t) => todoItem(t, true)).join("")}</ul>` : ""}
        ${todoInput("all", "예: 엘리아스 말투가 너무 다정함 / 같은 묘사 반복")}
        ${list.some((t) => t.done) ? '<p class="kpl-hint">✓ 해결한 건 다음에 💾 저장할 때 그 버전 메모에 붙고 목록에서 빠져요.</p>' : ""}
    </details>`;
  }
  function reorderView(secs) {
    const r = state.reorder;
    const byId = new Map(secs.map((x) => [x.sid, x]));
    const ids = r.ids.filter((id) => byId.has(id));
    const moved = ids.join() !== r.from.join();
    const n = ids.length;
    return `${presetBar()}
    <div class="kpl-reobar"><b>↕ 순서 바꾸기</b><small>화살표로 옮기고 <b>완료</b>를 누르면 실리에 한 번에 반영돼요.</small><div class="kpl-row">${btn("reorder-done", moved ? "✓ 완료" : "닫기", `sm ${moved ? "p" : ""}`)}${moved ? btn("reorder-cancel", "취소", "sm") : ""}</div></div>
    <div class="kpl-relist">${ids.map((id, i) => {
      const x = byId.get(id);
      const orig = r.from.indexOf(id);
      return `<div class="kpl-rerow ${x.marker ? "mk" : ""} ${x.en && !x.gOff ? "" : "off"} ${r.last === id ? "hit" : ""}"><span class="no">${i + 1}</span><span class="nm">${x.marker ? "📍 " : ""}${esc(x.name)}${orig !== i ? ` <em>${orig + 1}→${i + 1}</em>` : ""}</span>
            <span class="ops"><button type="button" data-act="mv" data-id="${esc(id)}" data-v="top" ${i ? "" : "disabled"} aria-label="맨 위로">⤒</button><button type="button" data-act="mv" data-id="${esc(id)}" data-v="-1" ${i ? "" : "disabled"} aria-label="위로">↑</button><button type="button" data-act="mv" data-id="${esc(id)}" data-v="1" ${i < n - 1 ? "" : "disabled"} aria-label="아래로">↓</button><button type="button" data-act="mv" data-id="${esc(id)}" data-v="end" ${i < n - 1 ? "" : "disabled"} aria-label="맨 아래로">⤓</button></span></div>`;
    }).join("")}</div>
    <p class="kpl-hint">📍는 Chat History처럼 내용 대신 자리를 잡아 주는 블록이에요. 이것도 같이 옮길 수 있어요. 📌 고정은 확장 화면에서만 위에 보이는 거라 실제 순서와 상관없어요.</p>`;
  }
  /* 1.15.22: 목록에서 바로 내용 복사 (스위치 왼쪽) */
  var COPY_IC = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"/></svg>';
  var CLEAR_IC = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4h6v3"/></svg>';
  var DONE_IC = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5.5 5.5L20 7"/></svg>';
  function markCopied(el) {
    if (!el.classList.contains("kpl-cp")) return;
    clearTimeout(el._kplT);
    el.classList.add("done");
    el.innerHTML = DONE_IC;
    el._kplT = setTimeout(() => {
      el.classList.remove("done");
      el.innerHTML = COPY_IC;
    }, 1400);
  }
  /* 클립보드 API가 막혔을 때: 화면 밖 글칸에 담아 복사해요 (토글이 접혀 있어도 되게) */
  function copyOffscreen(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.readOnly = true;
    ta.style.cssText = "position:fixed;top:0;left:-9999px;width:1px;height:1px;font-size:16px;opacity:0";
    document.body.appendChild(ta);
    let ok = false;
    try {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(0, text.length);
      ok = document.execCommand("copy");
    } catch {
    }
    ta.remove();
    return ok;
  }
  function editTab() {
    if (!cur()) return `${presetBar()}<div class="kpl-empty">프리셋을 골라 주세요.</div>`;
    const secs = state.secs;
    if (!secs) return `${presetBar()}<div class="kpl-empty">블록을 불러오는 중…</div>`;
    if (state.reorder) return reorderView(secs);
    const s = getSettings();
    const pins = new Set(s.pins[cur()] || []);
    const q = state.q.trim().toLowerCase();
    const list = secs.filter((x) => !x.marker && (!q || x.name.toLowerCase().includes(q) || x.content.toLowerCase().includes(q)));
    const rank = (x) => pins.has(x.sid) ? 0 : 1;
    const sorted = q ? list : list.slice().sort((a, b) => rank(a) - rank(b) || secs.indexOf(a) - secs.indexOf(b));
    const isOpen = (x) => pins.has(x.sid) || state.opened.has(x.sid);
    const todoCount = /* @__PURE__ */ new Map();
    for (const t of todos()) if (t.sid && !t.done) todoCount.set(t.sid, (todoCount.get(t.sid) || 0) + 1);
    const row = (x) => `<div class="kpl-brow ${x.en && !x.gOff ? "" : "off"} ${isOpen(x) ? "open" : ""}" data-row="${esc(x.sid)}">
        <button type="button" class="kpl-pin ${pins.has(x.sid) ? "on" : ""}" data-act="pin" data-id="${esc(x.sid)}" aria-label="고정">📌</button>
        <button type="button" class="kpl-bmain" data-act="open-block" data-id="${esc(x.sid)}"><b>${esc(x.name)}${!x.marker && x.role && x.role !== "system" ? ` <em class="kpl-role kpl-role-${x.role}">${ROLE_LABEL[x.role] || x.role}</em>` : ""}${state.drafts[x.sid] && state.drafts[x.sid].text !== x.content ? ' <em class="kpl-dirty" title="저장 안 함">●</em>' : ""}${x.gOff ? ' <em class="kpl-goff">📁 그룹 꺼짐</em>' : ""}${todoCount.get(x.sid) ? ` <em class="kpl-tbadge">🔖${todoCount.get(x.sid)}</em>` : ""}</b><small>${esc(cut(x.content.replace(/\s+/g, " "), 60)) || "(비어 있음)"}</small></button>
        <button type="button" class="kpl-cp" data-act="copy-block" data-id="${esc(x.sid)}" title="내용 복사" aria-label="「${esc(x.name)}」 내용 복사" ${(state.drafts[x.sid] ? state.drafts[x.sid].text : x.content) ? "" : "disabled"}>${COPY_IC}</button>
        <button type="button" class="kpl-cp kpl-clr" data-act="clear-row" data-id="${esc(x.sid)}" title="내용 비우기" aria-label="「${esc(x.name)}」 내용 비우기" ${(state.drafts[x.sid] ? state.drafts[x.sid].text : x.content) ? "" : "disabled"}>${CLEAR_IC}</button>
        <label class="kpl-tg"><input type="checkbox" data-toggle="${esc(x.sid)}" ${x.en ? "checked" : ""}><i></i></label>
    </div>${isOpen(x) ? editor(x, pins.has(x.sid)) : ""}`;
    const pinned = sorted.filter((x) => pins.has(x.sid));
    const rest = sorted.filter((x) => !pins.has(x.sid));
    return `${presetBar()}
    <div class="kpl-search"><input type="search" data-q value="${esc(state.q)}" placeholder="🔎 블록 이름이나 내용으로 찾기"></div>
    ${q ? "" : todoPanel()}
    ${state.secs?.length ? `<div class="kpl-totrow"><div class="kpl-total" data-total>${totalLine()}</div>${q ? "" : btn("reorder-start", "↕ 순서 바꾸기", "sm")}</div>` : ""}
    ${!q && pinned.length ? `<h5 class="kpl-sub">📌 고정</h5>${pinned.map(row).join("")}<h5 class="kpl-sub">나머지</h5>` : ""}
    <div class="kpl-blist">${rest.map(row).join("") || '<div class="kpl-empty">맞는 블록이 없어요.</div>'}</div>
    ${q ? "" : `<div class="kpl-row">${btn("add-block", "＋ 새 토글 추가 (맨 끝)", "sm")}</div>`}
    <p class="kpl-hint">📌로 자주 고치는 블록을 맨 위에 고정해요. 오른쪽 스위치로 바로 켜고 끌 수 있어요. 💾 저장할 때마다 버전이 남아요.</p>`;
  }
  var isHangul = (c) => c >= 4352 && c <= 4607 || c >= 12592 && c <= 12687 || c >= 43360 && c <= 43391 || c >= 44032 && c <= 55215 || c >= 55216 && c <= 55295;
  var isHan = (c) => c >= 13312 && c <= 19903 || c >= 19968 && c <= 40959 || c >= 63744 && c <= 64255 || c >= 131072 && c <= 205743;
  var isKana = (c) => c >= 12352 && c <= 12447 || c >= 12448 && c <= 12543 || c >= 12784 && c <= 12799 || c >= 65382 && c <= 65439 || c >= 110592 && c <= 110959;
  function tokens2(text) {
    let h = 0;
    for (const ch of String(text || "")) {
      const c = ch.codePointAt(0);
      h += isHangul(c) ? 50 : isHan(c) || isKana(c) ? 67 : 25;
    }
    return Math.ceil(h / 100);
  }
  var textOf = (x) => state.drafts[x.sid]?.text ?? x.content;
  var fmtTok = (n) => `~${n.toLocaleString()} 토큰`;
  function totalTokens() {
    let on = 0;
    let all = 0;
    for (const x of state.secs || []) {
      if (x.marker) continue;
      const n = tokens2(textOf(x));
      all += n;
      if (x.en && !x.gOff) on += n;
    }
    return { on, all };
  }
  var totalLine = () => {
    const t = totalTokens();
    return `켜진 토글 합계 <b>${fmtTok(t.on)}</b>${t.all !== t.on ? ` <span>· 전체 ${fmtTok(t.all)}</span>` : ""}`;
  };
  var draft = (x) => {
    var _a, _b;
    return (_a = state.drafts)[_b = x.sid] || (_a[_b] = { text: x.content, orig: x.content, note: "" });
  };
  var ROLES = [["system", "시스템"], ["user", "유저"], ["assistant", "어시스턴트"]];
  var ROLE_LABEL = { system: "시스템", user: "유저", assistant: "어시" };
  /* 이름·역할은 바로 저장해요 (토글 켜고 끄기처럼). 버전도 하나 남아요 */
  async function saveBlockMeta(sid, change) {
    const x = state.secs?.find((y) => y.sid === sid);
    if (!x || state.saveState[sid] === "meta") return;
    const note = change.name !== void 0 ? `이름: ${x.name} → ${change.name}` : `역할: ${ROLE_LABEL[x.role] || x.role} → ${ROLE_LABEL[change.role]} (${x.name})`;
    state.saveState[sid] = "meta";
    render();
    try {
      await saveBlock(cur(), sid, change, note);
      Object.assign(x, change);
      touchRecent(sid);
      save();
      toastr.success(change.name !== void 0 ? "토글 이름을 바꿨어요." : `「${x.name}」 토글을 ${ROLE_LABEL[change.role] === "어시" ? "어시스턴트" : ROLE_LABEL[change.role]} 메시지로 바꿨어요.`, APP, { timeOut: 2e3 });
    } catch (err) {
      toastr.error(/409/.test(err.message) ? "실리 기본(Stock) 프리셋은 고칠 수 없어요. 복사해서 쓰는 프리셋에서 해 주세요." : `저장 실패: ${err.message}`, APP);
    } finally {
      delete state.saveState[sid];
      if (state.open) render();
    }
  }
  function editor(x, pinned) {
    const e = draft(x);
    const id = esc(x.sid);
    const changed = e.orig !== void 0 && e.text !== e.orig;
    const saving2 = state.saveState[x.sid] === "saving";
    const mine = todos().filter((t) => t.sid === x.sid);
    return `<div class="kpl-inline">
    ${mine.length ? `<div class="kpl-btodo"><ul class="kpl-todos">${mine.map((t) => todoItem(t, false)).join("")}</ul></div>` : ""}
    <div class="kpl-bmeta">
      <input type="text" class="kpl-bname" data-bname="${id}" value="${esc(state.bname?.sid === x.sid ? state.bname.v : x.name)}" maxlength="120" placeholder="토글 이름" enterkeyhint="done" aria-label="토글 이름">
      ${x.marker ? "" : `<div class="kpl-seg kpl-roles" role="group" aria-label="메시지 역할">${ROLES.map(([r, l]) => `<button type="button" class="${(x.role || "system") === r ? "on" : ""}" data-act="set-role" data-id="${id}" data-v="${r}" ${state.saveState[x.sid] === "meta" ? "disabled" : ""}>${l}</button>`).join("")}</div>`}
    </div>
    <textarea class="kpl-editor" data-edit="${id}" ${pinned ? "data-pinned" : ""} spellcheck="false">${esc(e.text)}</textarea>
    <input type="text" class="kpl-memo" data-memo="${id}" value="${esc(e.note || "")}" placeholder="📝 메모 (왜 바꿨는지 · 저장한 버전에 붙어요)">
    <div class="kpl-row">${btn("save-block", saving2 ? "저장 중…" : changed ? "💾 저장" : "저장됨", `sm ${changed ? "p" : ""}`, `data-id="${id}" ${changed && !saving2 ? "" : "disabled"}`)}${btn("revert-block", "↺ 되돌리기", "sm", `data-id="${id}" ${changed ? "" : "disabled"}`)}${pinned ? "" : btn("close-block", "접기 ▴", "sm", `data-id="${id}"`)}<span class="sp"></span><small class="kpl-cnt" data-cnt="${id}">${fmtTok(tokens2(e.text))}</small></div>
    <div class="kpl-row kpl-blkops">${btn("add-block", "＋ 아래에 새 토글", "sm", `data-id="${id}"`)}<span class="sp"></span>${btn("del-block", "🗑️ 이 토글 삭제", "d sm", `data-id="${id}"`)}</div>
    ${changed ? `<details class="kpl-dd" data-dd="${id}" ${state.ddOpen.has(x.sid) ? "open" : ""}><summary>이번에 바꾼 부분 보기</summary><div class="kpl-dd-b">${state.ddOpen.has(x.sid) ? hunksHtml(e.orig, e.text) : ""}</div></details>` : ""}
    </div>`;
  }
  function fitEditors() {
    document.querySelectorAll("#kpl-root .kpl-editor").forEach(fitEditor);
  }
  var sizeKey = (t) => `${cur()}:${t.dataset.edit}`;
  function fitEditor(t) {
    const kept = getSettings().edH?.[sizeKey(t)];
    let px;
    if (kept) px = kept;
    else {
      const h = window.innerHeight;
      const pg = t.closest(".kpl-page");
      const st = pg ? pg.scrollTop : 0;
      const old = t.style.height;
      t.style.height = "auto";
      const need = t.scrollHeight + 4;
      px = t.hasAttribute("data-pinned") ? Math.max(Math.round(h * 0.65), Math.min(Math.round(h * 0.8), need)) : Math.min(Math.round(h * 0.5), Math.max(96, need));
      t.style.height = old;
      if (pg) pg.scrollTop = st;
    }
    t.dataset.fitH = String(px);
    if (t.style.height !== `${px}px`) t.style.height = `${px}px`;
    watchSize(t);
  }
  var sizeObs = null;
  function watchSize(t) {
    if (!window.ResizeObserver) return;
    sizeObs || (sizeObs = new ResizeObserver((entries) => {
      for (const e of entries) {
        const t2 = e.target;
        if (!t2.isConnected || !t2.dataset.fitH) continue;
        const h = Math.round(t2.offsetHeight);
        if (!h || Math.abs(h - Number(t2.dataset.fitH)) <= 2) continue;
        const s = getSettings();
        s.edH = s.edH || {};
        s.edH[sizeKey(t2)] = h;
        t2.dataset.fitH = String(h);
        const keys = Object.keys(s.edH);
        if (keys.length > 200) delete s.edH[keys[0]];
        save();
      }
    }));
    sizeObs.observe(t);
  }
  function replyList() {
    const s = getSettings();
    let list = s.samples.filter((x) => (state.allPresets || x.presetId === cur()) && x.source === "chat");
    if (state.filter === "rated") list = list.filter((x) => x.stars > 0);
    return state.filter === "best" ? list.slice().sort((a, b) => b.stars - a.stars || b.at - a.at) : list.slice().reverse();
  }
  /* 리롤 · 새 답변 — 생성 중엔 둘 대신 멈추기 버튼 하나 */
  var rerollBtn = () => {
    if (!activeChatId()) return "";
    const r = state.rerolling;
    if (r) {
      const isNew = r.kind === "new";
      return btn("stop-reroll", r.native ? "⏹ 멈추기" : r.started ? isNew ? "⏹ 생성 취소" : "⏹ 리롤 취소" : isNew ? "⏳ 새 답변 요청 중…" : "⏳ 리롤 요청 중…", "d sm");
    }
    return btn("do-reroll", "🎲 리롤", "sm") + btn("do-new", "💬 새 답변", "sm");
  };
  var selOn = () => state.sel && state.sel.tab === state.tab;
  var selBox = (k) => selOn() ? `<span class="kpl-selck ${state.sel.ids.has(String(k)) ? "on" : ""}">${state.sel.ids.has(String(k)) ? "✓" : ""}</span>` : "";
  var selBtn = () => selOn() ? "" : `${btn("sel-start", "☑ 선택", "sm")}${btn("lab-reset", "↺ 새 실험", "sm")}`;
  function selKeys() {
    if (state.tab === "replies") return replyList().map((x) => x.id);
    if (state.tab === "reroll" || state.tab === "solo") return state.sel?.fromReply ? [] : (state.reroll?.swipes || []).map((_, i) => String(i));
    if (state.tab === "versions") return versions().map((v) => v.id);
    return [];
  }
  function selBar() {
    if (!selOn()) return "";
    const n = state.sel.ids.size;
    const all = selKeys();
    const what = state.tab === "versions" ? "버전" : state.tab === "replies" ? "답변" : "리롤";
    return `<div class="kpl-selbar"><b>${n ? `${what} ${n}개 선택` : `지울 ${what}을 눌러 골라요`}</b><span class="sp"></span>${btn("sel-all", n && n === all.length ? "전체 해제" : "전체 선택", "sm", all.length ? "" : "disabled")}${btn("sel-del", `🗑️ 지우기${n ? ` ${n}` : ""}`, "d sm", n ? "" : "disabled")}${btn("sel-cancel", "취소", "sm")}</div>`;
  }
  function repliesTab() {
    if (!cur()) return `${presetBar()}<div class="kpl-empty">프리셋을 골라 주세요.</div>`;
    const list = replyList();
    return `${presetBar()}
    <div class="kpl-seg">${[["all", "최신순"], ["best", "별점순"], ["rated", "별점 준 것만"]].map(([k, l]) => `<button type="button" class="${state.filter === k ? "on" : ""}" data-act="filter" data-v="${k}">${l}</button>`).join("")}<button type="button" class="${state.allPresets ? "on" : ""}" data-act="all-presets">🗂️ 모든 프리셋</button></div>${list.length || activeChatId() ? `<div class="kpl-row"><span class="sp"></span>${selOn() ? "" : rerollBtn()}${list.length ? selBtn() : ""}</div>` : ""}
    <p class="kpl-hint">${state.allPresets ? "모든 프리셋의 답변을 같이 보여줘요. 프리셋을 바꾼 답변엔 🗂️ 표시가 붙어요." : "이 프리셋으로 나온 답변이 리롤까지 전부 쌓여요. 별점을 매겨 두면 그때 프롬프트에서 뭘 바꿨는지 같이 볼 수 있어요."}</p>
    <div class="kpl-rlist">${list.map((x) => {
      const vs = versions(x.presetId);
      const v = versionOf(x.presetId, x.versionId);
      const open = state.openRows.has(x.id);
      const i = vs.indexOf(v);
      const sl = sinceLastReply(x);
      return `<article class="kpl-reply ${open ? "open" : ""} ${selOn() && state.sel.ids.has(x.id) ? "selected" : ""}" data-selk="${esc(x.id)}">
            <div class="kpl-rh">${selBox(x.id)}${stars(x.stars || 0, x.id)}<button type="button" class="kpl-rt" data-act="row" data-k="${esc(x.id)}"><b>${state.allPresets ? `${esc(cut(pName(x.presetId), 12))} ` : ""}${vLabel(v)}</b><small>${fmtTime(x.at)} · ${x.m.len}자</small></button><button type="button" class="kpl-rdel" data-act="del-sample" data-id="${esc(x.id)}" title="이 답변 지우기" aria-label="지우기">🗑️</button></div>
            <button type="button" class="kpl-rex" data-act="row" data-k="${esc(x.id)}">${esc(open ? state.full[x.id] || (x.tr || x.ex) : cut((x.tr || x.ex).replace(/\s+/g, " "), 70))}${open && !state.full[x.id] && (x.tr || x.ex).length >= 1200 ? " …" : ""}</button>
            <div class="kpl-chips">${evalChips(x.eval)}${sinceChip(sl, v)}${noteChips(v, x)}</div>
            ${open ? `<div class="kpl-rmore">
                ${noteDetail(v, x)}
                ${sinceDetail(sl, v, vs, i)}
                ${x.eval ? evalDetail(x.eval) : `<div class="kpl-row">${btn("eval-sample", "🤖 분위기·캐릭터·문체 평가", "sm", `data-id="${esc(x.id)}"`)}<small class="kpl-hint">API 1번</small></div>`}
                <input type="text" class="kpl-memo" data-snote="${esc(x.id)}" value="${esc(x.note || "")}" placeholder="📝 이 답변 메모">
                <div class="kpl-row">${v ? btn("restore", "↺ 이 답변 때 프롬프트로 되돌리기", "warn sm", `data-id="${v.id}" data-p="${esc(x.presetId)}"`) : ""}${v && i > 0 ? btn("cmp-prev", "⇄ 이전 버전과 비교", "sm", `data-id="${v.id}" data-p="${esc(x.presetId)}"`) : ""}${v ? btn("save-new", "💾 새 프리셋으로", "sm", `data-id="${v.id}" data-p="${esc(x.presetId)}"`) : ""}${btn("solo-sample", "📄 지문 분석", "sm", `data-id="${esc(x.id)}"`)}${btn("todo-from-reply", "🔖", "sm", `data-id="${esc(x.id)}" title="다음에 고칠 것 적기"`)}</div>
            </div>` : ""}
        </article>`;
    }).join("") || '<div class="kpl-empty">아직 기록된 답변이 없어요.<br><small>이 프리셋으로 답변이 나오면 자동으로 들어와요.</small></div>'}</div>`;
  }
  function noteParts(v) {
    if (!v) return { why: "", solved: [] };
    let why = String(v.note || "");
    let solved = Array.isArray(v.solved) ? v.solved : [];
    const m = why.match(/(?:^|\s·\s)해결: (.*)$/);
    if (m) {
      why = why.slice(0, m.index).trim();
      if (!solved.length) solved = m[1].split(" / ").filter(Boolean);
    }
    return { why, solved };
  }
  var todosFrom = (x) => todos(x.presetId).filter((t) => t.from === x.id && !t.done);
  function noteChips(v, x) {
    const { why, solved } = noteParts(v);
    const open = x ? todosFrom(x) : [];
    return `${why ? `<span class="kpl-chip note">📝 ${esc(cut(why, 20))}</span>` : ""}${open.length ? `<span class="kpl-chip todo">🔖 ${esc(cut(open[0].text, 16))}${open.length > 1 ? ` 외 ${open.length - 1}` : ""}</span>` : ""}${solved.length ? `<span class="kpl-chip solved">✅ ${esc(cut(solved[0], 16))}${solved.length > 1 ? ` 외 ${solved.length - 1}` : ""}</span>` : ""}`;
  }
  function noteDetail(v, x) {
    const { why, solved } = noteParts(v);
    const open = x ? todosFrom(x) : [];
    if (!why && !solved.length && !open.length) return "";
    return `<div class="kpl-notes">${why ? `<div class="n note"><b>📝 왜 바꿨는지</b><span>${esc(why)}</span></div>` : ""}${open.length ? `<div class="n todo"><b>🔖 다음에 고칠 것</b>${open.map((t) => `<span>${esc(t.text)}</span>`).join("")}</div>` : ""}${solved.length ? `<div class="n solved"><b>✅ 이 버전에서 해결</b>${solved.map((t) => `<span>${esc(t)}</span>`).join("")}</div>` : ""}</div>`;
  }
  function changeChip(l) {
    if (!l) return "";
    if (l.first) return '<span class="kpl-chip chg">처음 기록</span>';
    if (isEmptyLog(l)) return '<span class="kpl-chip">변화 없음</span>';
    if (l.preset) return `<span class="kpl-chip chg">🗂️ 프리셋 → ${esc(cut(l.preset.to, 18))}</span>`;
    const names = [...l.modified.map((x) => x.name), ...l.toggled.map((x) => x.name), ...l.added.map((x) => x.name), ...l.removed.map((x) => x.name), ...l.renamed.map((x) => x.to), ...(l.roles || []).map((x) => x.name)];
    const extra = (l.moved ? 1 : 0) + (l.groups || []).length + (l.choices || []).length + (l.params || []).length + (l.inj || []).length + (l.model ? 1 : 0) + (l.wrap ? 1 : 0) + (l.cards || []).length + (l.persona ? 1 : 0);
    const n = new Set(names).size + extra;
    const first = names[0] || (l.model ? "모델" : l.params?.length ? "파라미터" : l.cards?.length ? "캐릭터 카드" : l.persona ? "페르소나" : "설정");
    return `<span class="kpl-chip chg">✎ ${esc(cut(first, 14))}${n > 1 ? ` 외 ${n - 1}곳` : ""}</span>`;
  }
  function sinceChip(sl, v) {
    if (!v) return '<span class="kpl-chip">버전 기록 없음</span>';
    if (sl?.same) return '<span class="kpl-chip">🔁 직전 답변과 같은 프롬프트</span>';
    return changeChip(sl?.prev && sl.log ? sl.log : v.log);
  }
  function sinceDetail(sl, v, vs, i) {
    if (!v) return "";
    const own = `<h5>${vLabel(v)}이(가) 될 때 바뀐 것 ${i > 0 ? `<small>(${vLabel(vs[i - 1])} → ${vLabel(v)})</small>` : ""}</h5>${logDetail(v.log)}`;
    if (!sl?.prev || !sl.pv) return own;
    const when = `<small>직전 답변 ${fmtTime(sl.prev.at)} · ${sl.cross ? `${esc(pName(sl.prev.presetId))} ` : ""}${vLabel(sl.pv)}</small>`;
    if (sl.cross) return `<h5>직전 답변 이후 바뀐 것 ${when}</h5>${logDetail(sl.log)}`;
    if (sl.same) return `<h5>직전 답변 이후 바뀐 것 ${when}</h5><p class="kpl-hint">🔁 프롬프트는 그대로예요. 리롤이라 달라진 거예요.</p><details class="kpl-dd"><summary>이 프롬프트가 된 마지막 수정</summary>${own}</details>`;
    const steps = stepsBetween(sl.prev.presetId, sl.pv, v);
    return `<h5>직전 답변 이후 바뀐 것 ${when}</h5>${steps > 1 ? `<p class="kpl-hint">그 사이 ${steps}번 고친 걸 합쳐서 보여줘요.</p>` : ""}${logDetail(sl.log)}`;
  }
  function rerollTab() {
    const r = state.reroll;
    if (!r) return '<div class="kpl-empty">불러오는 중…</div>';
    if (r.error) return `<div class="kpl-empty">${esc(r.error)}</div><div class="kpl-row">${btn("reroll-load", "↻ 다시 불러오기")}</div>`;
    const pick = r.pick || [];
    const cards = r.swipes.map((w, i) => {
      const smp = sampleByText(r.msgId, w.content);
      const v = smp ? versionOf(smp.presetId, smp.versionId) : null;
      const on = pick.includes(i);
      return `<article class="kpl-reply ${on && !selOn() ? "picked" : ""} ${state.openRows.has(`sw${i}`) ? "open" : ""} ${selOn() && state.sel.ids.has(String(i)) ? "selected" : ""}" data-selk="${i}">
            <div class="kpl-rh">${selBox(i)}<button type="button" class="kpl-ck ${on ? "on" : ""}" data-act="pick" data-v="${i}">${on ? pick.indexOf(i) === 0 ? "A" : "B" : ""}</button>
                <button type="button" class="kpl-rt" data-act="row" data-k="sw${i}"><b>리롤 ${i + 1}${i === r.active ? " · 지금 보이는 것" : ""}</b><small>${v ? `${vLabel(v)}${smp.stars ? ` · ${"★".repeat(smp.stars)}` : ""}` : "버전 모름"} · ${String(w.content).replace(/\s/g, "").length}자</small></button><button type="button" class="kpl-rdel" data-act="del-swipe" data-v="${i}" title="이 리롤 지우기" aria-label="지우기">🗑️</button></div>
            <button type="button" class="kpl-rex" data-act="row" data-k="sw${i}">${esc(state.openRows.has(`sw${i}`) ? shownText(w) : cut(String(shownText(w)).replace(/\s+/g, " "), 70))}</button>
            <button type="button" class="kpl-more" data-act="row" data-k="sw${i}">${state.openRows.has(`sw${i}`) ? "▴ 접기" : "▾ 전체 보기"}</button>
        </article>`;
    }).join("");
    const A = r.swipes[pick[0]];
    const B = r.swipes[pick[1]];
    let cmp = "";
    if (A && B) {
      const sa = sampleByText(r.msgId, A.content);
      const sb = sampleByText(r.msgId, B.content);
      const va = sa && versionOf(sa.presetId, sa.versionId);
      const vb = sb && versionOf(sb.presetId, sb.versionId);
      const same = va && vb && sa.presetId === sb.presetId && va.id === vb.id;
      const cross = va && vb && sa.presetId !== sb.presetId;
      const lab = (smp, v) => `${cross ? `「${esc(pName(smp.presetId))}」 ` : ""}${vLabel(v)}`;
      const ma = measure(A.content);
      const mb = measure(B.content);
      const num = [["답변 길이", "len", 0, "자"], ["평균 문장 길이", "sent", 0, "자"], ["대사 비율", "dialogue", 0, "%", 1], ["문단 길이", "para", 0, "자"]].map(([l, k, f, u, pct]) => `<tr><th>${l}</th><td>${((ma?.[k] || 0) * (pct ? 100 : 1)).toFixed(f)}${u}</td><td>${((mb?.[k] || 0) * (pct ? 100 : 1)).toFixed(f)}${u}</td></tr>`).join("");
      const key = `${r.msgId}:${pick.join("-")}`;
      const ai = getSettings().rerollAI?.[key];
      cmp = `<section class="kpl-sec"><h4>A · B 비교</h4>
            <p class="kpl-hint">${va && vb ? same ? `둘 다 같은 프롬프트(${vLabel(va)})로 나왔어요. 프롬프트 차이가 아니라 리롤마다 생기는 무작위성이에요.` : `${cross ? "프리셋 자체가 달라요" : "프롬프트가 달라요"}: A는 ${lab(sa, va)}, B는 ${lab(sb, vb)}.` : "둘 중 하나는 이 확장이 켜지기 전에 나온 답변이라 프롬프트 버전을 몰라요."}</p>
            ${va && vb && !same ? `<details class="kpl-dd" open><summary>그 사이 프롬프트에서 바뀐 것</summary>${spanLog(sa, va, sb, vb)}</details>` : ""}
            <table class="kpl-tbl sm"><thead><tr><th></th><th>A</th><th>B</th></tr></thead><tbody>${num}${evalRows(evalOf(A.content), evalOf(B.content))}</tbody></table>
            ${evalOf(A.content) && evalOf(B.content) ? "" : `<div class="kpl-row">${btn("eval-ab", "🤖 A·B 분위기·캐릭터·문체 평가", "sm")}<small class="kpl-hint">API 2번</small></div>`}
            <div class="kpl-row">${btn("reroll-ai", ai ? "🤖 다시 분석" : "🤖 왜 달라졌는지 AI 분석", "p")}</div>
            ${ai ? `<div class="kpl-ai"><span class="kpl-chip ai">AI 추정 · 확정 아님</span><div class="kpl-ai-t">${esc(ai.text)}</div><div class="kpl-row"><small>${fmtTime(ai.at)}</small><span class="sp"></span>${btn("del-ai", "🗑️ 분석 지우기", "d sm")}</div></div>
            ${(ai.qa || []).map((x) => `<div class="kpl-qa"><div class="q">🙋 ${esc(x.q)}</div><div class="a"><span class="kpl-chip ai">AI</span><div class="kpl-ai-t">${esc(x.a)}</div></div></div>`).join("")}
            ${ai.ctx ? `<div class="kpl-ask"><textarea data-ask rows="2" placeholder="분석에 대해 더 물어보기 (예: B 느낌으로 고정하려면 어느 블록을 고쳐야 해?)">${esc(state.ask || "")}</textarea>${btn("reroll-ask", "질문", "p sm")}</div>` : '<p class="kpl-hint">이전 분석이라 이어서 질문하려면 🤖 다시 분석을 눌러 주세요.</p>'}` : ""}
        </section>`;
    }
    return `<div class="kpl-row"><span class="kpl-hint">지금 채팅의 마지막 답변 리롤 ${r.swipes.length}개</span><span class="sp"></span>${selOn() ? "" : rerollBtn()}${selBtn()}${btn("reroll-load", "↻ 새로고침", "sm")}</div>
    <p class="kpl-hint">두 개를 눌러 A·B로 고르면 비교해요.</p>
    <div class="kpl-rlist">${cards || '<div class="kpl-empty">리롤이 없어요.</div>'}</div>${cmp}`;
  }
  var SOLO_SYS = '너는 롤플레이 프롬프트를 다루는 편집자다. 답변 하나를 프롬프트와 캐릭터 카드에 비춰 읽고 분석해라. (1) 이 답변의 특징: 어조, 시점, 문장 호흡, 묘사 밀도, 대사·지문 비중, 전개 방식을 구체적으로. (2) 프롬프트 지시 중 잘 지켜진 것과 안 지켜진 것: 블록 이름을 대고 근거가 되는 답변 속 표현을 짧게 인용. (3) 캐릭터 카드와 맞는 점·어긋난 점. (4) 아쉬운 점(반복, 상투적 표현, 늘어지는 부분 등). (5) 좋은 점은 살리고 아쉬운 점은 고치려면 어느 블록을 어떻게 고칠지, 고칠 문장을 그대로 한두 개 제안. 확실하지 않은 건 "가능성"으로 표현. 한국어, 짧은 불릿, 18줄 안쪽.';
  function soloTarget() {
    const t = state.solo;
    if (t?.text) return t;
    const r = state.reroll;
    if (!r?.swipes?.length) return null;
    const w = r.swipes[Math.min(r.soloPick ?? (r.active >= 0 ? r.active : r.swipes.length - 1), r.swipes.length - 1)] || r.swipes[0];
    return { chatId: r.chatId, msgId: r.msgId, text: w.content, shown: w.shown || "", label: `리롤 ${r.swipes.indexOf(w) + 1}` };
  }
  function soloTab() {
    const r = state.reroll;
    const t = soloTarget();
    const fromReply = !!state.solo?.text;
    let pickList = "";
    if (!fromReply && r?.swipes?.length) {
      const sel = Math.min(r.soloPick ?? (r.active >= 0 ? r.active : r.swipes.length - 1), r.swipes.length - 1);
      pickList = `<div class="kpl-rlist">${r.swipes.map((w, i) => {
        const smp2 = sampleByText(r.msgId, w.content);
        const v2 = smp2 ? versionOf(smp2.presetId, smp2.versionId) : null;
        return `<article class="kpl-reply ${i === sel && !selOn() ? "picked" : ""} ${selOn() && state.sel.ids.has(String(i)) ? "selected" : ""}" data-selk="${i}"><div class="kpl-rh">${selBox(i)}<button type="button" class="kpl-ck ${i === sel ? "on" : ""}" data-act="solo-pick" data-v="${i}">${i === sel ? "✓" : ""}</button>
                <button type="button" class="kpl-rt" data-act="solo-pick" data-v="${i}"><b>리롤 ${i + 1}${i === r.active ? " · 지금 보이는 것" : ""}</b><small>${v2 ? vLabel(v2) : "버전 모름"} · ${String(w.content).replace(/\s/g, "").length}자</small></button><button type="button" class="kpl-rdel" data-act="del-swipe" data-v="${i}" title="이 리롤 지우기" aria-label="지우기">🗑️</button></div></article>`;
      }).join("")}</div>`;
    }
    const head = fromReply ? `<div class="kpl-row"><span class="kpl-hint">답변 탭에서 고른 답변 · ${esc(state.solo.label || "")}</span><span class="sp"></span>${btn("solo-clear", "지금 채팅 답변으로", "sm")}</div>` : `<div class="kpl-row"><span class="kpl-hint">답변 하나를 프롬프트·캐릭터 카드에 비춰 읽어요. 분석할 리롤을 골라 주세요.</span><span class="sp"></span>${r?.swipes?.length ? selBtn() : ""}${btn("reroll-load", "↻ 새로고침", "sm")}</div>`;
    if (!t) return `${head}${r?.error ? `<div class="kpl-empty">${esc(r.error)}</div>` : '<div class="kpl-empty">불러오는 중…</div>'}`;
    const smp = sampleByText(t.msgId, t.text);
    const v = smp ? versionOf(smp.presetId, smp.versionId) : null;
    const m = measure(t.text);
    const ev = evalOf(t.text);
    const ai = getSettings().soloAI?.[hashText(t.text)];
    const stat = m ? [["길이", `${m.len}자`], ["평균 문장", `${Math.round(m.sent)}자`], ["대사", `${Math.round(m.dialogue * 100)}%`], ["문단", `${Math.round(m.para)}자`]].map(([k, x]) => `<span class="kpl-chip">${k} ${x}</span>`).join("") : "";
    return `${head}${pickList}
    <section class="kpl-sec"><h4>📄 분석할 지문 <small>${v ? `${smp.presetId !== cur() ? `「${esc(pName(smp.presetId))}」 ` : ""}${vLabel(v)}` : "프롬프트 버전 모름"}</small></h4>
        <button type="button" class="kpl-rex" data-act="row" data-k="solo-text">${esc(state.openRows.has("solo-text") ? t.shown || t.text : cut(String(t.shown || t.text).replace(/\s+/g, " "), 140))}</button>
        ${String(t.shown || t.text).length > 140 || state.openRows.has("solo-text") ? `<button type="button" class="kpl-more" data-act="row" data-k="solo-text">${state.openRows.has("solo-text") ? "▴ 접기" : "▾ 전체 보기"}</button>` : ""}
        ${ev ? evalDetail(ev) : `<div class="kpl-row">${btn("eval-solo", "🤖 분위기·캐릭터·문체 평가", "sm")}<small class="kpl-hint">API 1번</small></div>`}
        <div class="kpl-chips kpl-solostat">${stat}</div>
        <div class="kpl-row">${btn("solo-ai", ai ? "🤖 다시 분석" : "🤖 이 지문 AI 분석", "p")}${btn("todo-from-reply", "🔖 고칠 것 적기", "sm")}</div>
        ${ai ? `<div class="kpl-ai"><span class="kpl-chip ai">AI 추정 · 확정 아님</span><div class="kpl-ai-t">${esc(ai.text)}</div><div class="kpl-row"><small>${fmtTime(ai.at)}</small><span class="sp"></span>${btn("del-solo-ai", "🗑️ 분석 지우기", "d sm")}</div></div>
        ${(ai.qa || []).map((x) => `<div class="kpl-qa"><div class="q">🙋 ${esc(x.q)}</div><div class="a"><span class="kpl-chip ai">AI</span><div class="kpl-ai-t">${esc(x.a)}</div></div></div>`).join("")}
        <div class="kpl-ask"><textarea data-ask rows="2" placeholder="분석에 대해 더 물어보기 (예: 대사를 더 늘리려면 어느 블록을 고쳐야 해?)">${esc(state.ask || "")}</textarea>${btn("solo-ask", "질문", "p sm")}</div>` : ""}
    </section>`;
  }
  /* 번역본이 있으면 화면엔 번역본만 (원문은 답변 찾기·AI 분석에 그대로 써요) */
  var shownText = (w) => w && w.shown || w?.content || "";
  async function fullShown(x) {
    try {
      const sw = await getSwipes(x.chatId, x.msgId);
      const hit = sw.find((w) => sampleByText(x.msgId, w.content)?.id === x.id);
      if (hit) return shownText(hit);
    } catch {
    }
    return x.tr || x.ex;
  }
  /* 열린 채팅의 기록된 답변에 번역본 앞부분을 붙여 둬요(답변 탭 목록용). 번역을 지우면 같이 빠져요 */
  async function syncTr(chatId) {
    if (!chatId) return 0;
    const s = getSettings();
    const ids = [...new Set(s.samples.filter((x) => x.chatId === chatId).map((x) => x.msgId))];
    let n = 0;
    for (const mid of ids) {
      let sw;
      try {
        sw = await getSwipes(chatId, mid);
      } catch {
        continue;
      }
      for (const w of sw) {
        const x = s.samples.find((y) => y.msgId === mid && y.th === hashText(String(w.content || "")));
        if (!x) continue;
        const tr = w.shown ? String(w.shown).slice(0, 1200) : "";
        if ((x.tr || "") === tr) continue;
        if (tr) x.tr = tr;
        else delete x.tr;
        if (state.full) delete state.full[x.id];
        n++;
      }
    }
    if (n) save();
    return n;
  }
  async function fullText(x) {
    try {
      const sw = await getSwipes(x.chatId, x.msgId);
      const hit = sw.find((w) => sampleByText(x.msgId, w.content)?.id === x.id);
      if (hit) return hit.content;
    } catch {
    }
    return x.ex;
  }
  async function askFollowUp(ai) {
    const q = String(state.ask || "").trim();
    if (!ai?.ctx || !q) return toastr.info("물어볼 내용을 적어 주세요.", APP);
    await busy("AI가 답하는 중…", async () => {
      const msgs = [{ role: "system", content: ai.sys }, { role: "user", content: ai.ctx }, { role: "assistant", content: ai.text }];
      for (const x of ai.qa || []) msgs.push({ role: "user", content: x.q }, { role: "assistant", content: x.a });
      msgs.push({ role: "user", content: `${q}

(위 분석을 이어서 한국어로 짧게 답해. 프롬프트를 고치라고 할 땐 고칠 문장을 그대로 적어 줘.)` });
      const a = await generate(await pickConnection(activeChatId()), msgs, { maxTokens: 1200 });
      ai.qa = [...ai.qa || [], { q, a: a.trim(), at: Date.now() }].slice(-12);
      state.ask = "";
      save();
    });
  }
  function evalRows(a, b) {
    if (!a && !b) return "";
    const pct = (v) => v === null || v === void 0 ? "–" : `${v}%`;
    const au = a?.author || b?.author;
    return `<tr><th>🎭 분위기</th><td>${esc(a?.mood || "–")}</td><td>${esc(b?.mood || "–")}</td></tr><tr><th>🧬 캐릭터 일치</th><td>${pct(a?.char)}</td><td>${pct(b?.char)}</td></tr>${(a?.authorScore ?? b?.authorScore) !== null && (a?.authorScore ?? b?.authorScore) !== void 0 ? `<tr><th>✍️ ${esc(au || "작가")} 문체</th><td>${pct(a?.authorScore)}</td><td>${pct(b?.authorScore)}</td></tr>` : ""}`;
  }
  function spanLog(sa, va, sb, vb) {
    const steps = sa.presetId === sb.presetId ? stepsBetween(sa.presetId, va, vb) : 0;
    const back = sa.presetId === sb.presetId && versions(sa.presetId).indexOf(va) > versions(sa.presetId).indexOf(vb);
    return `${back ? '<p class="kpl-hint">B가 더 예전 버전이에요. 아래는 A → B 방향 차이예요.</p>' : ""}${steps > 1 ? `<p class="kpl-hint">그 사이 ${steps}번 고친 걸 합쳐서 보여줘요.</p>` : ""}${logDetail(versionLog(sa.presetId, va, sb.presetId, vb))}`;
  }
  var REROLL_SYS = '너는 롤플레이 프롬프트를 다루는 편집자다. 같은 장면에서 리롤로 나온 두 답변 A와 B를 비교해, (1) 느낌이 어떻게 다른지(어조, 문장 호흡, 묘사 밀도, 대사 비중, 캐릭터 반응, 전개 방향)를 구체적으로, (2) 왜 달라졌을지를 추정해라. 프롬프트가 같으면 샘플링 무작위성 때문에 프롬프트의 어떤 지시가 다르게 해석됐는지 짚고, 프롬프트가 다르면 어떤 변경이 영향을 줬을 가능성이 큰지 짚어라. (3) A와 B 중 원하는 쪽이 더 안정적으로 나오게 하려면 프롬프트를 어떻게 고치면 좋을지 한두 문장 제안. 확실하지 않은 건 "가능성"으로 표현. 한국어, 짧은 불릿, 14줄 안쪽. 리롤로 나온 두 답변을 비교하는 일이다.';
  var spanText = (sa, va, sb, vb) => logText(versionLog(sa.presetId, va, sb.presetId, vb));
  function logText(l) {
    if (!l || l.first) return "(처음 기록)";
    const out = [];
    for (const x of l.modified) out.push(`- 수정: ${x.name} ${(x.snip || []).map((s) => `「${s.del}」→「${s.add}」`).join(" ")}`);
    for (const x of l.toggled) out.push(`- ${x.en ? "켬" : "끔"}: ${x.name}`);
    for (const x of l.added) out.push(`- 추가: ${x.name}`);
    for (const x of l.removed) out.push(`- 삭제: ${x.name}`);
    if (l.moved) out.push("- 블록 순서 변경");
    for (const x of l.groups || []) out.push(`- 그룹 ${x.en ? "켬" : "끔"}: ${x.name}`);
    for (const x of l.choices || []) out.push(`- 선택지 「${x.q}」: ${x.from} → ${x.to}`);
    for (const x of l.params || []) out.push(`- ${paramName(x.k)}: ${valLabel(x.from)} → ${valLabel(x.to)}`);
    for (const x of l.inj || []) out.push(`- 넣는 위치 ${x.name}: ${injLabel(x.from)} → ${injLabel(x.to)}`);
    if (l.model) out.push(`- 모델: ${l.model.from} → ${l.model.to}`);
    if (l.wrap) out.push(`- 포장 형식: ${l.wrap.from} → ${l.wrap.to}`);
    for (const x of l.cards || []) out.push(`- 캐릭터 카드 수정: ${x.name}`);
    if (l.persona) out.push(l.persona.edit ? `- 페르소나 수정: ${l.persona.to}` : `- 페르소나: ${l.persona.from} → ${l.persona.to}`);
    if (l.preset) out.unshift(`- 프리셋 자체를 바꿈: ${l.preset.from} → ${l.preset.to} (블록은 이름이 같은 것끼리 비교)`);
    return out.join("\n") || "(변화 없음)";
  }
  function versionsTab() {
    if (!cur()) return `${presetBar()}<div class="kpl-empty">프리셋을 골라 주세요.</div>`;
    if (state.view?.kind === "ver") return versionDetail(versionOf(cur(), state.view.id));
    if (state.view?.kind === "cmp") return compareView();
    const vs = versions().slice().reverse();
    const best = (v) => Math.max(0, ...samplesOf(v.id).map((x) => x.stars || 0));
    return `${presetBar()}${selOn() ? "" : `<div class="kpl-row">${btn("save-new", "💾 새 프리셋으로 저장", "p sm")}${btn("download", "📥 휴대폰에 내려받기", "sm")}</div>`}<div class="kpl-row">${btn("cmp-open", "⇄ 두 버전 비교", "sm", Object.values(getSettings().presets).reduce((n, r) => n + r.versions.length, 0) < 2 || !vs.length ? "disabled" : "")}<span class="sp"></span>${vs.length ? selBtn() : ""}</div>
    <div class="kpl-rlist">${vs.map((v) => `<article class="kpl-reply tap ${selOn() && state.sel.ids.has(v.id) ? "selected" : ""}" data-act="ver" data-id="${v.id}" data-selk="${v.id}">
        <div class="kpl-rh">${selBox(v.id)}<b class="kpl-vno">${vLabel(v)}</b><small>${fmtTime(v.at)} · ${REASON[v.reason] || v.reason} · 답변 ${samplesOf(v.id).length}${best(v) ? ` · 최고 ${"★".repeat(best(v))}` : ""}${avgEval(v)}</small><button type="button" class="kpl-rdel" data-act="del-ver" data-id="${v.id}" title="이 버전 기록 지우기" aria-label="지우기">🗑️</button></div>
        <div class="kpl-chips">${logChips(v.log)}${noteChips(v)}</div>
    </article>`).join("") || '<div class="kpl-empty">아직 버전이 없어요.</div>'}</div>`;
  }
  function avgEval(v) {
    const ev = samplesOf(v.id).map((x) => x.eval).filter(Boolean);
    if (!ev.length) return "";
    const avg = (k) => {
      const n = ev.map((e) => e[k]).filter((x) => Number.isFinite(x));
      return n.length ? Math.round(n.reduce((a, b) => a + b, 0) / n.length) : null;
    };
    const c = avg("char");
    const w = avg("authorScore");
    return `${c !== null ? ` · 🧬 ${c}%` : ""}${w !== null ? ` · ✍️ ${w}%` : ""}`;
  }
  function versionDetail(v) {
    if (!v) {
      state.view = null;
      return versionsTab();
    }
    const vs = versions();
    const i = vs.indexOf(v);
    return `<div class="kpl-row">${btn("back", "‹ 버전 목록")}</div>
    <h3 class="kpl-h">${vLabel(v)} <small>${fmtTime(v.at)} · ${REASON[v.reason] || v.reason} · 답변 ${samplesOf(v.id).length}개</small></h3>
    <input type="text" class="kpl-memo" data-note="${v.id}" value="${esc(noteParts(v).why)}" placeholder="📝 수정 메모 (왜 바꿨는지)">
    ${noteParts(v).solved.length ? `<div class="kpl-notes"><div class="n solved"><b>✅ 이 버전에서 해결</b>${noteParts(v).solved.map((t) => `<span>${esc(t)}</span>`).join("")}</div></div>` : ""}
    <section class="kpl-sec"><h4>바뀐 것 ${i > 0 ? `<small>${vLabel(vs[i - 1])} → ${vLabel(v)}</small>` : ""}</h4>${logDetail(v.log)}</section>
    <div class="kpl-two">${btn("cmp-prev", "⇄ 이전 버전과 비교", "", `data-id="${v.id}" ${i > 0 ? "" : "disabled"}`)}${btn("restore", "↺ 이 버전으로 복원", "warn", `data-id="${v.id}"`)}</div>
    <div class="kpl-row">${btn("save-new", "💾 이 버전을 새 프리셋으로", "sm", `data-id="${v.id}"`)}${btn("download", "📥 이 버전 내려받기", "sm", `data-id="${v.id}"`)}</div>
    <div class="kpl-row">${btn("del-ver", "🗑️ 이 버전 기록 지우기", "d sm", `data-id="${v.id}"`)}</div>`;
  }
  var versionSelect = (name, value, pid = cur()) => `<select data-sel="${name}">${versions(pid).slice().reverse().map((v) => `<option value="${v.id}" ${value === v.id ? "selected" : ""}>${vLabel(v)} · ${fmtTime(v.at)}${noteParts(v).why ? ` · ${esc(cut(noteParts(v).why, 14))}` : ""}</option>`).join("")}</select>`;
  function compareView() {
    const vs = versions();
    const c = state.compare || {};
    const other = Object.entries(getSettings().presets).find(([id, r]) => id !== cur() && r.versions.length)?.[0];
    const pa = c.pa && presetRec(c.pa) ? c.pa : vs.length < 2 && other ? other : cur();
    const vsa = versions(pa);
    const A = versionOf(pa, c.a) || (pa === cur() ? vs[vs.length - 2] : vsa[vsa.length - 1]);
    const B = versionOf(cur(), c.b) || vs[vs.length - 1];
    state.compare = { pa, a: A?.id, b: B?.id };
    const cross = pa !== cur();
    let body = '<div class="kpl-empty">버전이 두 개 이상 있어야 비교할 수 있어요.</div>';
    if (A && B) {
      const aMap = new Map(A.sections.map((x) => [x.sid, x]));
      const bMap = new Map(B.sections.map((x) => [x.sid, x]));
      const aIdent = new Map(A.sections.filter((x) => x.ident).map((x) => [x.ident, x]));
      const rows = [];
      const used = /* @__PURE__ */ new Set();
      const adds = [];
      let same = 0;
      const aName = /* @__PURE__ */ new Map();
      for (const x of A.sections) if (!aName.has(x.name)) aName.set(x.name, x);
      for (const y of B.sections) {
        let x = aMap.get(y.sid) || (y.ident && !bMap.has(aIdent.get(y.ident)?.sid) && !used.has(aIdent.get(y.ident)?.sid) ? aIdent.get(y.ident) : null);
        if (!x && aName.get(y.name) && !bMap.has(aName.get(y.name).sid) && !used.has(aName.get(y.name).sid)) x = aName.get(y.name);
        if (!x) {
          adds.push(y);
          continue;
        }
        used.add(x.sid);
        const tags = [];
        if (x.en !== y.en) tags.push(y.en ? "켬" : "끔");
        if (x.name !== y.name) tags.push(`이름: ${esc(x.name)} → ${esc(y.name)}`);
        if (x.h === y.h && !tags.length) {
          same++;
          continue;
        }
        rows.push(`<div class="kpl-cmp mod"><h5>✎ ${esc(y.name)} ${tags.length ? `<small>${tags.join(" · ")}</small>` : ""}</h5>${x.h !== y.h ? hunksHtml(blob(x.h), blob(y.h)) : ""}</div>`);
      }
      const dels = A.sections.filter((x) => !used.has(x.sid));
      const one = (cls, sign, x, tag) => `<div class="kpl-cmp ${cls}"><h5>${sign} ${cross ? "" : `${cls === "add" ? "추가" : "삭제"} · `}${esc(x.name)}</h5><pre class="kpl-pre"><${tag}>${esc(blob(x.h))}</${tag}></pre></div>`;
      const group = (cls, sign, xs, tag, title) => xs.length > 2 ? `<details class="kpl-cmp ${cls} kpl-cmpgrp"><summary><h5>${sign} ${title} ${xs.length}개</h5><small>${xs.map((x) => esc(x.name)).join(" · ")}</small></summary>${xs.map((x) => one(cls, sign, x, tag)).join("")}</details>` : xs.map((x) => one(cls, sign, x, tag)).join("");
      rows.push(group("add", "＋", adds, "ins", cross ? "이후 프리셋에만 있는 블록" : "추가된 블록"));
      rows.push(group("del", "－", dels, "del", cross ? "이전 프리셋에만 있던 블록" : "삭제된 블록"));
      const extLog = versionLog(pa, A, cur(), B);
      const extOnly = { ...extLog, added: [], removed: [], modified: [], toggled: [], renamed: [], moved: false };
      if (!isEmptyLog(extOnly)) rows.unshift(`<div class="kpl-cmp mod"><h5>⚙️ 블록 밖에서 바뀐 것</h5>${logDetail(extOnly)}</div>`);
      body = `${rows.join("") || '<div class="kpl-empty">두 버전의 블록 내용이 같아요.</div>'}${same ? `<p class="kpl-hint">그대로인 블록 ${same}개는 숨겼어요.</p>` : ""}`;
    }
    return `<div class="kpl-row">${btn("back", "‹ 버전 목록")}</div>
    <div class="kpl-cmpsel"><label>이전 <select data-sel="cmp-pa">${Object.entries(getSettings().presets).filter(([, r]) => r.versions.length).map(([id, r]) => `<option value="${esc(id)}" ${id === pa ? "selected" : ""}>🗂️ ${esc(cut(r.name, 18))}${id === cur() ? " (이 프리셋)" : ""}</option>`).join("")}</select>${versionSelect("cmp-a", A?.id, pa)}</label><span>→</span><label>이후 <small class="kpl-hint">🗂️ ${esc(cut(rec()?.name || "", 18))}</small>${versionSelect("cmp-b", B?.id)}</label></div>
    ${cross ? '<p class="kpl-hint">다른 프리셋끼리는 이름이 같은 블록끼리 맞춰 비교해요.</p>' : ""}
    <p class="kpl-hint"><del>지운 글</del> <ins>넣은 글</ins></p>${body}`;
  }
  function settingsTab() {
    const s = getSettings();
    const conns = state.conns || [];
    const use = getHostUse();
    const kb = Math.round((use.bytes || storageBytes()) / 1024);
    return `<div class="kpl-row">${btn("tab", "‹ 돌아가기", "", 'data-v="edit"')}</div>
    <section class="kpl-sec"><h4>⚙️ 설정</h4><div class="kpl-grp">
        <label class="kpl-f wide"><span>AI 분석에 쓸 연결</span><select data-set="aiConnection"><option value="">지금 채팅의 연결 (기본)</option>${conns.map((c) => `<option value="${esc(c.id)}" ${s.aiConnection === c.id ? "selected" : ""}>${esc(c.name || c.model || c.id)}</option>`).join("")}</select></label>
        <label class="kpl-f"><span>창 꾸미기</span><select data-set="skin">${SKINS.map(([v, l]) => `<option value="${v}" ${(SKIN_MODE[s.skin] ? s.skin : "default") === v ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        <label class="kpl-f"><span>밝기${SKIN_MODE[s.skin] ? " <small>(기본 꾸미기에서만)</small>" : ""}</span><select data-set="theme" ${SKIN_MODE[s.skin] ? "disabled" : ""}><option value="auto" ${s.theme === "auto" ? "selected" : ""}>자동</option><option value="light" ${s.theme === "light" ? "selected" : ""}>라이트</option><option value="dark" ${s.theme === "dark" ? "selected" : ""}>다크</option></select></label>
        <label class="kpl-f ck"><input type="checkbox" data-set="autoEval" ${s.autoEval ? "checked" : ""}><span>답변이 나올 때마다 분위기·캐릭터·문체 자동 평가 <small>(답변마다 API 1번 더)</small></span></label>
        <label class="kpl-f ck"><input type="checkbox" data-set="fabShown" ${s.fabHidden ? "" : "checked"}><span>🧪 열기 버튼 보이기</span></label>
    </div>
    <p class="kpl-hint">저장 공간 ${kb}KB${use.bytes ? " (압축해서 실리 서버 user/files/kkangtong-promptlab.json에 저장)" : ""}. 블록 글은 버전끼리 같으면 한 번만 저장돼요. 답변은 최근 500개까지 남아요.</p>
    ${use.over ? '<p class="kpl-warn">한도를 넘어서 지금은 이 기기에만 저장되고 있어요. 안 쓰는 버전 기록을 지워 주세요.</p>' : kb > 750 ? '<p class="kpl-warn">저장 공간이 꽤 찼어요. 안 쓰는 버전 기록을 지워 주세요.</p>' : ""}
    <div class="kpl-row">${btn("export", "⬇️ 기록 내보내기 (.json)", "sm")}${btn("fab-reset", "열기 버튼 위치 처음대로", "sm")}</div>
    ${getRescueInfo() ? `<p class="kpl-hint">${fmtTime(getRescueInfo().at)}에 기록이 한꺼번에 많이 줄었어요. 줄기 직전 기록(버전 ${getRescueInfo().v}개 · 답변 ${getRescueInfo().r}개)이 이 기기에 남아 있어요.</p><div class="kpl-row">${btn("rescue", "↺ 줄기 전 기록으로 되돌리기", "warn sm")}</div>` : ""}</section>
    <section class="kpl-sec"><h4>🩺 기록 진단</h4>
    <p class="kpl-hint">리롤·새 답변이 답변 탭에 안 뜨면 여기를 봐 주세요. 최근에 기록이 안 된 이유가 남아요(창을 새로고침하면 비워져요).${clockSkew ? ` 실리 서버 시계가 이 기기보다 ${Math.round(Math.abs(clockSkew) / 1e3)}초 ${clockSkew > 0 ? "빨라요" : "느려요"} — 맞춰서 비교하고 있어요.` : ""}</p>
    <div class="kpl-row">${btn("diag-sync", "🔄 지금 채팅 다시 훑기", "sm")}</div>
    ${diagLog.length ? `<div class="kpl-diag">${diagLog.slice().reverse().map((d) => `<div><small>${fmtTime(d.at)}</small> ${esc(d.msg)}</div>`).join("")}</div>` : '<p class="kpl-hint">아직 남은 기록이 없어요.</p>'}
    </section>`;
  }
  function shell() {
    const r = rec();
    const tab = state.tab;
    const body = { edit: editTab, replies: repliesTab, reroll: rerollTab, solo: soloTab, versions: versionsTab, settings: settingsTab }[tab] || editTab;
    return `<header class="kpl-top"><span class="kpl-logo">🧪</span><div class="kpl-ttl"><b>프롬프트 랩</b><small>${r ? `${esc(r.name)} · 버전 ${r.versions.length}개` : "프리셋을 골라 주세요"}</small></div>
        <button type="button" class="kpl-labsw ${labOff() ? "off" : ""}" data-act="lab-toggle" title="${labOff() ? "실험이 꺼져 있어요. 누르면 다시 기록해요" : "누르면 실험을 꺼요(답변 기록 멈춤)"}">${labOff() ? "⏸ 실험 끔" : "🧪 실험 중"}</button><button class="kpl-ic" data-act="tab" data-v="settings" title="설정">⚙️</button><button class="kpl-ic" data-act="close" title="닫기">✕</button></header>
    <nav class="kpl-tabs">${TABS.map(([k, ic, l]) => `<button class="${tab === k ? "on" : ""}" data-act="tab" data-v="${k}"><span>${ic}</span>${l}</button>`).join("")}</nav>
    ${labOff() ? `<div class="kpl-offbar"><span>⏸ 실험 꺼짐 · 지금 나오는 답변·리롤은 기록하지 않아요</span><button type="button" data-act="lab-toggle">▶ 다시 켜기</button></div>` : ""}
    ${state.busy ? `<div class="kpl-busy"><span>⏳ ${esc(state.busy)} <i data-busy-t>${busySecs()}</i></span>${state.abort ? '<button type="button" data-act="cancel-busy">취소</button>' : ""}</div>` : ""}
    <main class="kpl-page ${selOn() ? "selmode" : ""}">${body()}</main>${selBar()}`;
  }
  function render() {
    const root = document.getElementById("kpl-root");
    paintFab();
    if (!root || !state.open) return;
    root.dataset.theme = resolveTheme();
    const page = root.querySelector(".kpl-page");
    const top = page?.scrollTop || 0;
    const ae = document.activeElement;
    const keepFocus = ae && root.contains(ae) && (ae.matches("[data-q]") ? "[data-q]" : ae.matches("[data-edit]") ? `[data-edit="${CSS.escape(ae.dataset.edit)}"]` : ae.matches("[data-memo]") ? `[data-memo="${CSS.escape(ae.dataset.memo)}"]` : ae.matches("[data-bname]") ? `[data-bname="${CSS.escape(ae.dataset.bname)}"]` : ae.matches("[data-ask]") ? "[data-ask]" : ae.matches("[data-todo-in]") ? `[data-todo-in="${CSS.escape(ae.dataset.todoIn)}"]` : null);
    const caret = keepFocus ? [ae.selectionStart, ae.selectionEnd, ae.scrollTop] : null;
    const inner = new Map([...root.querySelectorAll("[data-edit]")].map((t) => [t.dataset.edit, t.scrollTop]));
    for (const [k, v] of Object.entries(state.edScroll || {})) if (!inner.has(k)) inner.set(k, v);
    state.edScroll = Object.fromEntries(inner);
    let anchor = null;
    if (page) {
      const pt = page.getBoundingClientRect().top;
      const want = state.anchor && page.querySelector(`[data-row="${CSS.escape(state.anchor)}"]`);
      const el = want || [...page.querySelectorAll("[data-row]")].find((x) => x.getBoundingClientRect().bottom > pt + 4);
      if (el) anchor = { sel: `[data-row="${CSS.escape(el.dataset.row)}"]`, off: el.getBoundingClientRect().top - pt };
    }
    try {
      root.querySelector(".kpl-pop").innerHTML = shell();
    } catch (err) {
      console.error(LOG, err);
      root.querySelector(".kpl-pop").innerHTML = `<header class="kpl-top"><span class="kpl-logo">🧪</span><div class="kpl-ttl"><b>프롬프트 랩</b><small>화면을 그리다 오류가 났어요</small></div><button class="kpl-ic" data-act="close">✕</button></header><main class="kpl-page"><p class="kpl-warn">${esc(err?.stack || err)}</p></main>`;
    }
    const key = `${state.tab}/${state.view?.kind || ""}/${state.view?.id || ""}`;
    const np = root.querySelector(".kpl-page");
    fitEditors();
    for (const t of root.querySelectorAll("[data-edit]")) {
      const v = inner.get(t.dataset.edit);
      if (v) t.scrollTop = v;
    }
    if (np && state.lastKey === key) {
      np.scrollTop = top;
      const el = anchor && np.querySelector(anchor.sel);
      if (el) np.scrollTop += el.getBoundingClientRect().top - np.getBoundingClientRect().top - anchor.off;
    }
    state.lastKey = key;
    if (keepFocus) {
      const el = root.querySelector(keepFocus);
      if (el) {
        el.focus();
        try {
          el.setSelectionRange(caret[0], caret[1]);
          el.scrollTop = caret[2];
        } catch {
        }
      }
    }
  }
  app.render = render;
  async function presetReallyGone(id) {
    try {
      const full = await api(`/api/prompts/${encodeURIComponent(id)}/full`);
      const row = full?.preset;
      if (!full || typeof full !== "object" || !row || typeof row !== "object") return false;
      return gone(row);
    } catch (err) {
      return err?.status === 404 || err?.status === 410;
    }
  }
  async function refreshPresets() {
    let ok = false;
    try {
      presetList = await listPresets();
      ok = true;
    } catch (err) {
      presetList = [];
      toastr.error(`프리셋을 못 불러왔어요: ${err.message}`, APP);
    }
    if (ok) {
      const s = getSettings();
      const have = new Map(presetList.map((p) => [p.id, p]));
      let changed = false;
      const dropped = /* @__PURE__ */ new Set();
      const wasCur = cur();
      for (const [id, r] of Object.entries(s.presets)) {
        const p = have.get(id);
        if (p && r.name !== p.name) {
          r.name = p.name;
          changed = true;
        }
        /* 목록에 안 보인다고 바로 지우지 않아요. 실리에 직접 물어서 정말 없을 때만 기록을 정리해요 */
        if (!p && presetList.length && await presetReallyGone(id) && forgetPreset(id)) {
          changed = true;
          dropped.add(id);
        }
      }
      if (changed) save();
      if (wasCur && dropped.has(wasCur)) {
        toastr.info("보던 프리셋이 실리에서 지워져서 확장 기록도 정리했어요.", APP, { timeOut: 3e3 });
        state.secs = null;
        state.drafts = {};
        state.view = null;
        const pid = activeChatId() ? await presetForChat(activeChatId()).catch(() => null) : null;
        if (pid && have.has(pid)) return choosePreset(pid);
      }
    }
    render();
  }
  var presetWatch = null;
  var touchedPresets = /* @__PURE__ */ new Set();
  function onPresetWrite(id) {
    if (id) touchedPresets.add(id);
    clearTimeout(presetWatch);
    presetWatch = setTimeout(async () => {
      const ids = [...touchedPresets];
      touchedPresets.clear();
      presetsChanged();
      if (!state.open) return;
      await refreshPresets();
      if (cur() && (!ids.length || ids.includes(cur()))) {
        await loadSecs();
        snapshot(cur(), { reason: "marinara" }).then(() => state.open && render()).catch(() => {
        });
      }
    }, 900);
  }
  async function loadSecs() {
    if (!cur()) return;
    try {
      state.secs = (await readPreset(cur())).sections;
    } catch (err) {
      state.secs = [];
      toastr.error(err.message, APP);
    }
    render();
  }
  async function choosePreset(id, { apply = false } = {}) {
    const s = getSettings();
    if (!id) return;
    if (id !== cur() && !await settleEdits()) return render();
    if (apply) applyToChat(id);
    s.current = id;
    if (s.presets[id]) s.presets[id].tracked = true;
    save();
    state.secs = null;
    state.drafts = {};
    state.opened = /* @__PURE__ */ new Set();
    state.view = null;
    render();
    await Promise.all([loadSecs(), snapshot(id).catch(() => {
    })]);
    render();
  }
  /* 확장에서 고른 프리셋(채팅별). 리롤·생성 직전에 실리 쪽 설정이 이걸로 돼 있는지 한 번 더 맞춰요 */
  var appliedPreset = /* @__PURE__ */ new Map();
  async function ensureAppliedPreset(chatId) {
    const want = appliedPreset.get(chatId);
    if (!want) return;
    try {
      const chat = await api(`/api/chats/${encodeURIComponent(chatId)}`);
      if (chat && chat.promptPresetId !== want) {
        await api(`/api/chats/${encodeURIComponent(chatId)}`, { method: "PATCH", body: { promptPresetId: want } });
        console.info(LOG, "생성 전에 채팅 프리셋을 다시 맞췄어요", want);
      }
      const effConn = chat?.mode === "roleplay" ? await effectiveConnection(chat) : null;
      if (effConn && appliedConn.get(chatId) === effConn.id) {
        const conn = effConn;
        if (conn && conn.promptPresetId && conn.promptPresetId !== want) await api(`/api/connections/${encodeURIComponent(conn.id)}`, { method: "PATCH", body: { promptPresetId: want } });
      }
    } catch (err) {
      console.warn(LOG, "preset ensure", err);
    }
  }
  var appliedConn = /* @__PURE__ */ new Map();
  async function applyToChat(id) {
    const chatId = activeChatId();
    if (!chatId) return;
    const name = (presetList || []).find((p) => p.id === id)?.name || "이 프리셋";
    try {
      const { changed, blocker } = await applyPresetToChat(chatId, id);
      appliedPreset.set(chatId, id);
      if (blocker) {
        const other = (presetList || []).find((p) => p.id === blocker.presetId)?.name || "다른 프리셋";
        const ok = await Popup.show.confirm("연결 프리셋이 우선이에요", `이 채팅의 연결 「${esc(blocker.name)}」에 프리셋 「${esc(other)}」이 지정돼 있어서, 롤플 채팅에선 그게 먼저 쓰여요.<br><br>연결의 프리셋도 「${esc(name)}」로 바꿀까요?<br><small>이 연결을 쓰는 다른 롤플 채팅에도 같이 적용돼요.</small>`);
        if (ok === POPUP_RESULT.AFFIRMATIVE) {
          await applyPresetToConnection(blocker.id, id);
          appliedConn.set(chatId, blocker.id);
          toastr.success(`채팅과 연결 둘 다 「${name}」로 바꿨어요.`, APP, { timeOut: 2500 });
        } else toastr.warning(`채팅 프리셋은 바꿨지만, 연결 프리셋 「${other}」이 계속 먼저 쓰여요.`, APP, { timeOut: 4e3 });
        return;
      }
      if (changed) toastr.success(`실리 프리셋도 「${name}」로 바꿨어요.`, APP, { timeOut: 2500 });
    } catch (err) {
      console.error(LOG, err);
      toastr.error(`실리 프리셋을 바꾸지 못했어요: ${err.message || err}`, APP);
    }
  }
  function catchUp() {
    const c = activeChatId();
    if (!c) return;
    Promise.all([reconcileChat(c).catch(() => 0), syncReplies(c).catch(() => 0)]).then(([gone, added]) => {
      if ((gone || added) && state.open) render();
    }).catch((err) => console.warn(LOG, "sync", err));
  }
  async function loadReroll() {
    const chatId = activeChatId();
    if (!chatId) {
      state.reroll = { error: "열려 있는 채팅이 없어요." };
      return render();
    }
    state.reroll = state.reroll?.chatId === chatId ? { ...state.reroll, loading: true } : null;
    render();
    try {
      const msg = await lastAssistantOf(chatId);
      if (!msg) {
        state.reroll = { error: "이 채팅에 답변이 없어요." };
        return render();
      }
      let swipes = await getSwipes(chatId, msg.id);
      swipes = swipes.filter((w) => String(w.content || "").trim()).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      if (!swipes.length) swipes = [{ index: Number(msg.activeSwipeIndex) || 0, content: msg.content, createdAt: msg.createdAt }];
      const cut0 = presetRec(cur())?.resetAt || 0;
      const total = swipes.length;
      if (cut0) swipes = swipes.filter((w) => (serverTime(w.createdAt || msg.createdAt) || Date.now()) >= cut0);
      if (!swipes.length) {
        state.reroll = { error: "새 실험을 시작한 뒤로 나온 리롤이 아직 없어요." };
        catchUp();
        return render();
      }
      const activePos = Math.max(0, swipes.findIndex((w) => (Number(w.index) || 0) === (Number(msg.activeSwipeIndex) || 0)));
      const fresh = state.freshReply || state.reroll?.msgId !== msg.id || state.reroll?.swipes?.length !== swipes.length;
      state.freshReply = false;
      const keep = !fresh ? state.reroll.pick : null;
      const soloPick = !fresh ? state.reroll.soloPick : void 0;
      state.reroll = { chatId, msgId: msg.id, swipes, hidden: total - swipes.length, active: swipes.some((w) => (Number(w.index) || 0) === (Number(msg.activeSwipeIndex) || 0)) ? activePos : -1, soloPick, pick: keep || (swipes.length > 1 ? [Math.max(0, swipes.length - 2), swipes.length - 1] : [0]) };
      catchUp();
    } catch (err) {
      state.reroll = { error: `리롤을 못 불러왔어요: ${err.message}` };
    }
    render();
  }
  var busySecs = () => state.busyAt ? `${Math.floor((Date.now() - state.busyAt) / 1e3)}초` : "";
  var busyTick = null;
  async function busy(label, fn) {
    if (state.busy) return;
    const tok = {};
    const ctl = /^AI/.test(label) ? new AbortController() : null;
    state.busy = label;
    state.busyTok = tok;
    state.busyAt = Date.now();
    state.abort = ctl;
    setAISignal(ctl?.signal);
    clearInterval(busyTick);
    busyTick = setInterval(() => {
      const t = document.getElementById("kpl-root")?.querySelector("[data-busy-t]");
      if (t) t.textContent = busySecs();
    }, 1e3);
    render();
    try {
      return await fn();
    } catch (err) {
      if (ctl?.signal.aborted) return;
      console.error(LOG, err);
      toastr.error(/409/.test(err.message) ? "실리 기본(Stock) 프리셋은 고칠 수 없어요. 복사해서 쓰는 프리셋에서 해 주세요." : err.message || String(err), APP);
    } finally {
      if (state.busyTok === tok) endBusy();
    }
  }
  function endBusy() {
    state.busy = null;
    state.busyTok = null;
    state.busyAt = 0;
    state.abort = null;
    setAISignal(null);
    clearInterval(busyTick);
    busyTick = null;
    render();
  }
  async function isCurrent(pid, vid) {
    if (!vid) return true;
    try {
      const now = await snapshot(pid);
      return now?.id === vid;
    } catch {
      return false;
    }
  }
  async function saveNew(pid, vid) {
    const r = presetRec(pid);
    const v = vid ? versionOf(pid, vid) : null;
    const base = r?.name || "프리셋";
    const name = await Popup.show.input("💾 새 프리셋으로 저장", `${v ? `${vLabel(v)} 때의 프롬프트를` : "지금 프롬프트를"} 실리에 새 프리셋으로 만들어요. 원래 프리셋은 그대로예요.<br>이름:`, `${base}${v ? ` ${vLabel(v)}` : ""} 저장본`);
    if (name === null || !String(name).trim()) return;
    let newId2 = null;
    await busy("새 프리셋 만드는 중…", async () => {
      const cur0 = await isCurrent(pid, vid);
      newId2 = await saveAsNewPreset(pid, cur0 ? null : vid, String(name).trim());
      presetList = await listPresets();
      toastr.success(`실리에 「${String(name).trim()}」 프리셋을 만들었어요.`, APP, { timeOut: 2500 });
    });
    if (!newId2) return render();
    const chatId = activeChatId();
    if (chatId && await Popup.show.confirm("실리에서 바로 쓸까요?", `실리에서 쓰는 프리셋도 새 프리셋 「${esc(String(name).trim())}」으로 바꿀까요?<br><small>실리 프리셋은 모든 채팅에 같이 적용돼요. 취소하면 만들기만 해요.</small>`) === POPUP_RESULT.AFFIRMATIVE) return choosePreset(newId2, { apply: true });
    return render();
  }
  async function downloadPreset(pid, vid) {
    const r = presetRec(pid) || { name: (presetList || []).find((p) => p.id === pid)?.name || "preset" };
    const v = vid ? versionOf(pid, vid) : null;
    const cur0 = await isCurrent(pid, vid);
    const def = cur0 ? r.name : `${r.name} ${vLabel(v)}`;
    const asked = await Popup.show.input("📥 휴대폰에 내려받기", "이 이름으로 저장돼요. 파일 이름이 되고, 실리에 다시 가져올 때 프리셋 이름도 이걸로 들어가요.<br>이름:", def);
    if (asked === null) return;
    const name = String(asked).trim() || def;
    await busy("파일 만드는 중…", async () => {
      let text = cur0 ? await exportPreset(pid) : await exportVersion(pid, vid, name);
      try {
        const j = JSON.parse(text);
        if (j?.data?.preset) {
          j.data.preset.name = name;
          text = JSON.stringify(j, null, 2);
        }
      } catch {
      }
      const file = `${name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "preset"}.json`;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
      a.download = file;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 3e4);
      toastr.success(`📥 ${file} 로 내려받았어요. 실리 프리셋 가져오기로 다시 넣을 수 있어요.`, APP, { timeOut: 4e3 });
    });
  }
  async function deleteSelected() {
    const s = getSettings();
    const ids = [...state.sel.ids];
    if (!ids.length) return;
    if (state.tab === "versions") {
      const vs = ids.map((id) => versionOf(cur(), id)).filter(Boolean);
      const linked = vs.flatMap((v) => samplesOf(v.id).filter((x) => x.source === "chat"));
      if (await Popup.show.confirm("버전 기록 지우기", `버전 ${vs.length}개(${vs.map(vLabel).join(", ")}) 기록을 지울까요? 실리 프리셋은 그대로예요.`) !== POPUP_RESULT.AFFIRMATIVE) return;
      const alsoChat = linked.length && await Popup.show.confirm("답변도 실리에서 지울까요?", `이 버전들로 나온 답변 ${linked.length}개가 실리 채팅에 남아 있어요. 채팅에서도 지울까요?<br><small>취소하면 버전 기록만 지우고 채팅은 그대로 둬요.</small>`) === POPUP_RESULT.AFFIRMATIVE;
      await busy(`버전 ${vs.length}개 지우는 중…`, async () => {
        if (alsoChat) for (const x of linked.slice().sort((a, b) => b.at - a.at)) {
          try {
            await deleteReplyInMarinara(x.chatId, x.msgId, x.th);
          } catch (err) {
            console.warn(LOG, err);
          }
        }
        else if (linked.length) ignoreReplies(linked);
        for (const v of vs) deleteVersion(cur(), v.id);
        toastr.success(`버전 ${vs.length}개를 지웠어요.`, APP, { timeOut: 2e3 });
      });
      state.sel = null;
      state.view = null;
      return render();
    }
    let items;
    if (state.tab === "replies") items = ids.map((id) => s.samples.find((x) => x.id === id)).filter(Boolean).map((x) => ({ chatId: x.chatId, msgId: x.msgId, th: x.th, at: x.at }));
    else {
      const r = state.reroll;
      items = ids.map((i) => r?.swipes?.[Number(i)]).filter(Boolean).map((w) => ({ chatId: r.chatId, msgId: r.msgId, th: hashText(w.content), at: Number(w.index) || 0 }));
    }
    if (!items.length) return;
    const whole = state.tab !== "replies" && items.length === state.reroll?.swipes?.length && !state.reroll?.hidden;
    const msg = `선택한 ${state.tab === "replies" ? "답변" : "리롤"} ${items.length}개를 실리 채팅에서도 지워요.${whole ? "<br><b>리롤을 전부 골라서 메시지 자체가 지워져요.</b>" : state.tab === "replies" ? "<br><small>리롤이 하나만 남은 답변은 메시지째 지워져요.</small>" : ""}<br><small>별점·메모·평가 기록도 같이 지워져요.</small>`;
    if (await Popup.show.confirm("선택한 것 지우기", msg) !== POPUP_RESULT.AFFIRMATIVE) return;
    let n = 0;
    await busy(`${items.length}개 지우는 중…`, async () => {
      for (const it of items.sort((a, b) => b.at - a.at)) {
        try {
          await deleteReplyInMarinara(it.chatId, it.msgId, it.th);
        } catch (err) {
          console.warn(LOG, err);
          toastr.error(`하나를 못 지웠어요: ${err.message}`, APP);
          continue;
        }
        forgetReply(it.msgId, it.th);
        n++;
      }
      toastr.success(`${n}개를 지웠어요.`, APP, { timeOut: 2e3 });
    });
    state.sel = null;
    if (state.tab === "replies") return render();
    for (const k of Object.keys(s.rerollAI || {})) if (k.startsWith(`${state.reroll?.msgId}:`)) delete s.rerollAI[k];
    save();
    state.freshReply = true;
    return loadReroll();
  }
  async function removeReply(chatId, msgId, th) {
    const kind = await replyDeleteKind(chatId, msgId, th);
    const what = kind === "swipe" ? "실리 채팅에서 이 리롤을 지워요." : kind === "message" ? "이 답변은 리롤이 하나뿐이라 <b>메시지 자체</b>가 지워져요." : "실리 채팅엔 이미 없어서 여기 기록만 지워요.";
    if (await Popup.show.confirm("답변 지우기", `${what}<br><small>별점·메모·평가 기록도 같이 지워져요.</small>`) !== POPUP_RESULT.AFFIRMATIVE) return false;
    let done = false;
    await busy("지우는 중…", async () => {
      if (kind !== "gone") await deleteReplyInMarinara(chatId, msgId, th);
      forgetReply(msgId, th);
      done = true;
      toastr.success(kind === "gone" ? "기록을 지웠어요." : "실리에서도 지웠어요.", APP, { timeOut: 2e3 });
    });
    return done;
  }
  function addTodo(box) {
    if (!box || !cur()) return;
    const inp = box.querySelector("[data-todo-in]");
    const text = String(inp?.value || "").trim();
    if (!text) return toastr.info("고칠 내용을 적어 주세요.", APP);
    const scope = box.dataset.todoScope;
    const sid = scope === "all" ? box.querySelector("[data-todo-blk]")?.value || null : scope;
    const latest = getSettings().samples.filter((x) => x.presetId === cur() && x.source === "chat").reduce((a, b) => !a || b.at > a.at ? b : a, null);
    todos().push({ id: `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, text, sid, at: Date.now(), done: false, from: latest?.id || null });
    if (state.todoText) delete state.todoText[scope];
    if (scope === "all") state.todoBlk = "";
    state.todoOpen = true;
    save();
    render();
    document.querySelector(`#kpl-root [data-todo-in="${CSS.escape(scope)}"]`)?.focus();
  }
  async function closeBlock(sid) {
    await settleEdits([sid]);
    delete state.drafts[sid];
    state.opened.delete(sid);
    render();
  }
  var dirtyIds = () => (state.secs || []).filter((x) => state.drafts[x.sid] && state.drafts[x.sid].text !== x.content).map((x) => x.sid);
  async function saveBlocks(sids) {
    const presetId = cur();
    const items = sids.map((sid) => ({ x: state.secs?.find((y) => y.sid === sid), d: state.drafts[sid] })).filter(({ x, d }) => x && d && d.text !== x.content);
    if (!items.length) return true;
    for (const { x } of items) state.saveState[x.sid] = "saving";
    render();
    let ok = true;
    try {
      await snapshot(presetId).catch(() => {
      });
      const done = [];
      for (const { x, d } of items) {
        const text = d.text;
        try {
          await patchBlock(presetId, x.sid, { content: text });
          x.content = text;
          done.push({ x, d });
          touchRecent(x.sid);
        } catch (err) {
          ok = false;
          toastr.error(/409/.test(err.message) ? "실리 기본(Stock) 프리셋은 고칠 수 없어요. 복사해서 쓰는 프리셋에서 해 주세요." : `「${x.name}」 저장 실패: ${err.message}`, APP);
        }
      }
      if (done.length) {
        const notes = done.map(({ d }) => d.note?.trim()).filter(Boolean);
        const tl = todos(presetId);
        const solved = tl.filter((t) => t.done);
        const base = notes.join(" / ");
        const note = base;
        if (solved.length) getSettings().todos[presetId] = tl.filter((t) => !t.done);
        try {
          const v = await snapshot(presetId, { reason: "edit", note });
          if (v && solved.length) v.solved = [...v.solved || [], ...solved.map((t) => t.text)];
        } catch (err) {
          console.warn(LOG, err);
        }
        for (const { x, d } of done) {
          d.orig = x.content;
          d.note = "";
        }
      }
      save();
    } finally {
      for (const { x } of items) delete state.saveState[x.sid];
      if (state.open) render();
    }
    return ok;
  }
  async function settleEdits(sids = dirtyIds()) {
    sids = sids.filter((sid) => dirtyIds().includes(sid));
    if (!sids.length) return true;
    const names = sids.map((sid) => state.secs.find((x) => x.sid === sid)?.name).filter(Boolean);
    const r = await Popup.show.confirm("저장 안 한 수정이 있어요", `「${names.map(esc).join("」, 「")}」 고친 걸 실리 프리셋에 저장할까요?<br><small>취소하면 고친 내용을 버려요.</small>`);
    if (r === POPUP_RESULT.AFFIRMATIVE) return saveBlocks(sids);
    for (const sid of sids) {
      const x = state.secs.find((y) => y.sid === sid);
      const d = state.drafts[sid];
      if (x && d) {
        d.text = x.content;
        d.orig = x.content;
      }
    }
    return true;
  }
  function touchRecent(sid) {
    const s = getSettings();
    const list = (s.recents[cur()] || []).filter((x) => x !== sid);
    list.unshift(sid);
    s.recents[cur()] = list.slice(0, 12);
  }
  async function onClick(ev) {
    if (selOn() && !ev.target.closest(".kpl-selbar, .kpl-tabs, .kpl-top")) {
      const it = ev.target.closest("[data-selk]");
      if (it) {
        ev.preventDefault();
        ev.stopPropagation();
        const k = it.dataset.selk;
        if (state.sel.ids.has(k)) state.sel.ids.delete(k);
        else state.sel.ids.add(k);
        return render();
      }
    }
    const sum = ev.target.closest("[data-todo-panel] > summary");
    if (sum) {
      state.todoOpen = !sum.parentElement.open;
      return;
    }
    const el = ev.target.closest("[data-act]");
    if (!el || !document.getElementById("kpl-root")?.contains(el)) return;
    const s = getSettings();
    const act = el.dataset.act;
    const id = el.dataset.id;
    switch (act) {
      case "close":
        return closePopup();
      case "tab":
        state.sel = null;
        state.reorder = null;
        state.tab = el.dataset.v;
        state.view = null;
        if (state.tab === "edit" && cur()) loadSecs();
        if (state.tab === "reroll" || state.tab === "solo") loadReroll();
        if (state.tab === "settings") connections(true).then((c) => {
          state.conns = c;
          render();
        });
        if ((state.tab === "versions" || state.tab === "replies") && cur()) snapshot(cur()).then(render).catch(() => {
        });
        if (state.tab === "replies") catchUp();
        return render();
      case "preset-chat": {
        const chatId = activeChatId();
        const pid = chatId ? await presetForChat(chatId).catch(() => null) : null;
        if (!pid) return toastr.info("실리에서 쓰는 채팅 완성 프리셋을 못 찾았어요. 목록에서 골라 주세요.", APP);
        return choosePreset(pid);
      }
      case "pin": {
        const list = s.pins[cur()] || [];
        if (list.includes(id)) {
          if (s.recents[cur()]) s.recents[cur()] = s.recents[cur()].filter((x2) => x2 !== id);
          const x = state.secs?.find((y) => y.sid === id);
          if (x && state.drafts[id] && state.drafts[id].text !== x.content) state.opened.add(id);
          else {
            state.opened.delete(id);
            delete state.drafts[id];
          }
        }
        s.pins[cur()] = list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
        save();
        return render();
      }
      case "open-block": {
        const x = state.secs?.find((y) => y.sid === id);
        if (!x) return;
        if ((s.pins[cur()] || []).includes(id)) return;
        if (state.opened.has(id)) return closeBlock(id);
        state.opened.add(id);
        render();
        setTimeout(() => document.querySelector(`#kpl-root .kpl-brow[data-row="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" }), 30);
        return;
      }
      case "close-block":
        return closeBlock(id);
      case "set-role": {
        const x = state.secs?.find((y) => y.sid === id);
        const r = el.dataset.v;
        if (!x || !ROLE_LABEL[r] || (x.role || "system") === r) return;
        return saveBlockMeta(id, { role: r });
      }
      case "revert-block": {
        const x = state.secs?.find((y) => y.sid === id);
        if (x) {
          const d = draft(x);
          d.text = d.orig;
          render();
        }
        return;
      }
      case "save-block":
        state.anchor = id;
        try {
          return await saveBlocks([id]);
        } finally {
          state.anchor = null;
        }
      case "filter":
        state.filter = el.dataset.v;
        return render();
      case "all-presets":
        state.allPresets = !state.allPresets;
        return render();
      case "cancel-busy": {
        state.abort?.abort();
        endBusy();
        return toastr.info("취소했어요.", APP);
      }
      case "eval-sample": {
        const x = s.samples.find((y) => y.id === id);
        if (!x) return;
        await busy("AI가 답변을 읽는 중…", async () => {
          let text = x.ex;
          try {
            const sw = await getSwipes(x.chatId, x.msgId);
            const hit = sw.find((w) => sampleByText(x.msgId, w.content)?.id === x.id);
            if (hit) text = hit.content;
          } catch {
          }
          x.eval = await evaluateReply(x.chatId, text, x.presetId);
          save();
        });
        return;
      }
      case "eval-ab": {
        const r = state.reroll;
        const pair = [r.swipes[r.pick[0]], r.swipes[r.pick[1]]];
        await busy("AI가 A·B를 읽는 중…", async () => {
          for (const w of pair) {
            const smp = sampleByText(r.msgId, w.content);
            const ev2 = await evaluateReply(r.chatId, w.content, smp?.presetId || cur());
            if (smp) smp.eval = ev2;
          }
          save();
        });
        return;
      }
      case "star": {
        const x = s.samples.find((y) => y.id === id);
        if (!x) return;
        const n = Number(el.dataset.v);
        x.stars = x.stars === n ? 0 : n;
        save();
        return render();
      }
      case "row": {
        const k = el.dataset.k;
        if (state.openRows.has(k)) state.openRows.delete(k);
        else state.openRows.add(k);
        render();
        const x = state.openRows.has(k) && s.samples.find((y) => y.id === k);
        if (x && (x.tr || x.ex).length >= 1200 && !state.full[x.id]) {
          state.full[x.id] = await fullShown(x);
          render();
        }
        return;
      }
      case "del-sample": {
        const x = s.samples.find((y) => y.id === id);
        if (!x) return;
        return removeReply(x.chatId, x.msgId, x.th);
      }
      case "del-swipe": {
        const r = state.reroll;
        const w = r?.swipes?.[Number(el.dataset.v)];
        if (!w) return;
        if (!await removeReply(r.chatId, r.msgId, hashText(w.content))) return;
        const gone = Number(el.dataset.v);
        for (const k of Object.keys(s.rerollAI || {})) {
          const [m, pk] = k.split(":");
          if (m === r.msgId && pk.split("-").some((n) => Number(n) >= gone)) delete s.rerollAI[k];
        }
        save();
        state.reroll.pick = [];
        state.reroll.soloPick = void 0;
        state.freshReply = true;
        return loadReroll();
      }
      case "del-ai": {
        const r = state.reroll;
        if (!r || await Popup.show.confirm("분석 지우기", "이 A·B 분석과 이어서 한 질문·답을 지울까요?") !== POPUP_RESULT.AFFIRMATIVE) return;
        delete s.rerollAI?.[`${r.msgId}:${r.pick.join("-")}`];
        save();
        return render();
      }
      case "pick": {
        const i = Number(el.dataset.v);
        const p = state.reroll.pick || [];
        state.reroll.pick = p.includes(i) ? p.filter((x) => x !== i) : [...p, i].slice(-2);
        return render();
      }
      case "reroll-load":
        return loadReroll();
      case "sel-start":
        state.sel = { tab: state.tab, ids: /* @__PURE__ */ new Set(), fromReply: state.tab === "solo" && !!state.solo?.text };
        if (state.sel.fromReply) {
          state.solo = null;
          state.freshReply = true;
          loadReroll();
        }
        return render();
      case "sel-cancel":
        state.sel = null;
        return render();
      case "sel-all": {
        const all = selKeys();
        state.sel.ids = state.sel.ids.size === all.length ? /* @__PURE__ */ new Set() : new Set(all);
        return render();
      }
      case "sel-del":
        return deleteSelected();
      case "stop-reroll": {
        const r = state.rerolling;
        if (!r) return;
        state.rerolling = null;
        setFabBusy(false);
        let stopped = false;
        try {
          stopped = globalThis.__kplMarinara.stopGen();
        } catch {
        }
        if (!stopped) await abortGeneration(r.chatId).catch(() => {
        });
        toastr.info(r.kind === "new" ? "새 답변 생성을 멈췄어요." : "리롤을 멈췄어요.", APP, { timeOut: 1800 });
        render();
        setTimeout(() => {
          if (state.open) {
            catchUp();
            if (state.tab === "reroll" || state.tab === "solo") loadReroll();
          }
        }, 1500);
        return;
      }
      case "do-new": {
        /* 새 답변: 실리 입력창을 비운 채 보내기를 누른 것과 같아요 (마지막 답변 뒤에 새 답변이 생겨요) */
        const chatId = activeChatId();
        if (!chatId || state.rerolling) return;
        if (globalThis.__kplMarinara.isBusy()) {
          toastr.warning("지금은 새 답변을 만들 수 없어요. 이미 생성 중이면 끝난 뒤에 눌러 주세요.", APP, { timeOut: 4e3 });
          return;
        }
        state.rerolling = { chatId, at: Date.now(), started: false, kind: "new" };
        render();
        {
          const why = globalThis.__kplMarinara.newReply();
          if (why) {
            state.rerolling = null;
            toastr.warning(why, APP, { timeOut: 4500 });
            return render();
          }
        }
        setTimeout(() => {
          if (state.rerolling?.kind === "new" && !state.rerolling.started) {
            state.rerolling = null;
            toastr.warning("새 답변이 시작되지 않았어요. 실리에서 이 채팅 화면을 열어 둔 채로 다시 눌러 주세요.", APP, { timeOut: 4500 });
            if (state.open) render();
          }
        }, 5e3);
        setTimeout(() => {
          if (state.rerolling?.at && Date.now() - state.rerolling.at > 29e4) {
            state.rerolling = null;
            if (state.open) render();
          }
        }, 3e5);
        return;
      }
      case "do-reroll": {
        const chatId = activeChatId();
        if (!chatId || state.rerolling) return;
        state.rerolling = { chatId, at: Date.now(), started: false };
        render();
        Promise.resolve(globalThis.__kplMarinara.reroll()).then((why) => {
          if (!why) return;
          state.rerolling = null;
          toastr.warning(why, APP, { timeOut: 4e3 });
          if (state.open) render();
        }).catch((err) => console.warn(LOG, "reroll", err));
        setTimeout(() => {
          if (state.rerolling && !state.rerolling.started) {
            state.rerolling = null;
            toastr.warning("리롤이 시작되지 않았어요. 실리에서 이 채팅 화면을 열어 둔 채로 다시 눌러 주세요(이미 답변 생성 중이면 끝난 뒤에).", APP, { timeOut: 4e3 });
            if (state.open) render();
          }
        }, 5e3);
        setTimeout(() => {
          if (state.rerolling?.at && Date.now() - state.rerolling.at > 29e4) {
            state.rerolling = null;
            if (state.open) render();
          }
        }, 3e5);
        return;
      }
      case "clear-row": {
        /* 토글 줄의 빨간 휴지통: 토글은 남기고 내용만 비워요.
           펼쳐져 있으면 편집 칸만 비우고(💾 저장 전까지 반영 안 함), 접혀 있으면 한 번 묻고 바로 저장해요. */
        const x = state.secs?.find((y) => y.sid === id);
        if (!x) return;
        const t = document.querySelector(`#kpl-root [data-edit="${CSS.escape(id)}"]`);
        const d = draft(x);
        if (t) {
          if (!t.value) return;
          d.text = "";
          t.value = "";
          render();
          toastr.info("편집 칸을 비웠어요. 💾 저장해야 반영되고, ↺ 되돌리기로 돌아와요.", APP, { timeOut: 2500 });
          return;
        }
        if (!(d.text || x.content)) return;
        if (await Popup.show.confirm("내용을 비울까요?", `「${esc(x.name)}」 토글 내용을 비우고 바로 저장해요.<br><small>토글 자체는 남아요. 이전 내용은 🕘 버전 탭에서 되돌릴 수 있어요.</small>`) !== POPUP_RESULT.AFFIRMATIVE) return;
        d.text = "";
        state.anchor = id;
        try {
          await saveBlocks([id]);
        } finally {
          state.anchor = null;
        }
        return;
      }
      case "copy-block": {
        const t = document.querySelector(`#kpl-root [data-edit="${CSS.escape(id)}"]`);
        const x = state.secs?.find((y) => y.sid === id);
        const text = t ? t.value : x ? textOf(x) : "";
        if (!text) {
          toastr.info(`「${x?.name || "토글"}」 내용이 비어 있어서 복사할 게 없어요.`, APP, { timeOut: 1800 });
          return;
        }
        let ok = false;
        try {
          await navigator.clipboard.writeText(text);
          ok = true;
        } catch {
        }
        if (!ok && t) {
          const [a, b, st] = [t.selectionStart, t.selectionEnd, t.scrollTop];
          t.focus();
          t.select();
          try {
            ok = document.execCommand("copy");
          } catch {
            ok = false;
          }
          t.setSelectionRange(a, b);
          t.scrollTop = st;
          t.blur();
        }
        if (!ok && !t) ok = copyOffscreen(text);
        /* 목록 버튼은 ✓로 알려 주니 알림을 띄우지 않아요 (연달아 복사할 때 알림이 목록을 가려서) */
        if (ok && el.classList.contains("kpl-cp")) return markCopied(el);
        if (ok) toastr.success(`「${x?.name || "토글"}」 내용을 복사했어요 (${fmtTok(tokens2(text))}).`, APP, { timeOut: 1800 });
        else toastr.error("복사하지 못했어요. 토글을 펼쳐서 편집창을 길게 눌러 전체 선택해 주세요.", APP);
        return;
      }
      case "reorder-start": {
        const ids = (state.secs || []).map((x) => x.sid);
        state.reorder = { ids: ids.slice(), from: ids, last: null };
        return render();
      }
      case "reorder-cancel":
        state.reorder = null;
        return render();
      case "mv": {
        const r = state.reorder;
        if (!r) return;
        const i = r.ids.indexOf(id);
        if (i < 0) return;
        const [x] = r.ids.splice(i, 1);
        const v = el.dataset.v;
        const to = v === "top" ? 0 : v === "end" ? r.ids.length : Math.max(0, Math.min(r.ids.length, i + Number(v)));
        r.ids.splice(to, 0, x);
        r.last = id;
        return render();
      }
      case "reorder-done": {
        const r = state.reorder;
        if (!r) return;
        if (r.ids.join() === r.from.join()) {
          state.reorder = null;
          return render();
        }
        await busy("순서 바꾸는 중…", async () => {
          await reorderBlocks(cur(), r.ids);
          state.reorder = null;
          await loadSecs();
          toastr.success("토글 순서를 바꿨어요. 실리 프리셋에도 반영됐어요.", APP, { timeOut: 2200 });
        });
        return render();
      }
      case "add-block": {
        const after = id || null;
        const ref = after && state.secs?.find((x) => x.sid === after);
        const name = await Popup.show.input("＋ 새 토글", `${ref ? `「${esc(ref.name)}」 바로 아래에` : "맨 끝에"} 새 토글을 만들어요. 실리 프리셋에 바로 생겨요.<br>이름:`, "");
        if (name === null || !String(name).trim()) return;
        await busy("토글 만드는 중…", async () => {
          const sid = await addBlock(cur(), { name: String(name).trim(), afterSid: after, groupId: ref?.g || null, order: (state.secs || []).map((x) => x.sid) });
          await loadSecs();
          if (sid) {
            state.opened.add(sid);
            state.anchor = sid;
          }
          toastr.success(`「${String(name).trim()}」 토글을 만들었어요. 내용을 쓰고 💾 저장해 주세요.`, APP, { timeOut: 2500 });
        });
        render();
        const t = document.querySelector(`#kpl-root [data-edit="${CSS.escape(state.anchor || "")}"]`);
        state.anchor = null;
        if (t) {
          t.scrollIntoView({ block: "center" });
          t.focus();
        }
        return;
      }
      case "del-block": {
        const x = state.secs?.find((y) => y.sid === id);
        if (!x) return;
        if (await Popup.show.confirm("토글 삭제", `「${esc(x.name)}」 토글을 실리 프리셋에서 지울까요?<br><small>지우기 전 상태가 버전으로 남아서, 버전 탭에서 되돌릴 수 있어요.</small>`) !== POPUP_RESULT.AFFIRMATIVE) return;
        await busy("토글 지우는 중…", async () => {
          await removeBlock(cur(), x.sid, x.name);
          state.opened.delete(x.sid);
          delete state.drafts[x.sid];
          await loadSecs();
          toastr.success(`「${x.name}」 토글을 지웠어요.`, APP, { timeOut: 2e3 });
        });
        return render();
      }
      case "del-preset": {
        const r0 = rec();
        const name = r0?.name || (presetList || []).find((p) => p.id === cur())?.name || "이 프리셋";
        if (await Popup.show.confirm("프리셋 삭제", `「${esc(name)}」 프리셋을 <b>실리에서 지울까요?</b><br><small>확장의 버전·답변 기록도 같이 정리돼요. 채팅 내용은 그대로예요. 되돌릴 수 없으니 필요하면 먼저 📥 내려받기 해 두세요.</small>`) !== POPUP_RESULT.AFFIRMATIVE) return;
        const gone = cur();
        await busy("프리셋 지우는 중…", async () => {
          await deletePreset(gone);
          state.secs = null;
          state.drafts = {};
          state.view = null;
          state.opened = /* @__PURE__ */ new Set();
          toastr.success(`「${name}」 프리셋을 지웠어요.`, APP, { timeOut: 2500 });
        });
        presetList = null;
        await refreshPresets();
        const pid = activeChatId() ? await presetForChat(activeChatId()).catch(() => null) : null;
        const next = pid && pid !== gone && (presetList || []).some((p) => p.id === pid) ? pid : (presetList || [])[0]?.id;
        if (next) return choosePreset(next);
        return render();
      }
      case "save-new":
        return saveNew(el.dataset.p || cur(), id || null);
      case "download":
        return downloadPreset(el.dataset.p || cur(), id || null);
      case "diag-sync": {
        const c = activeChatId();
        if (!c) {
          toastr.info("열려 있는 채팅이 없어요.", APP);
          return;
        }
        if (labOff()) diag("실험 끔 상태라 다시 훑기도 쉬어요");
        const n = await syncReplies(c, 3).catch((err) => (toastr.warning(`다시 훑기 실패: ${err?.message || err}`, APP), 0));
        toastr.info(n ? `답변 ${n}개를 새로 기록했어요.` : "새로 기록할 답변이 없었어요. 아래 진단을 봐 주세요.", APP, { timeOut: 3e3 });
        return render();
      }
      case "lab-toggle": {
        const off = !labOff();
        setLabOff(off);
        toastr.info(off ? "실험을 껐어요. 이제 나오는 답변·리롤은 기록하지 않아요(자동 평가도 멈춤). 편집·버전·분석은 그대로 쓸 수 있어요." : "실험을 다시 켰어요. 지금부터 나오는 답변부터 다시 쌓여요. 꺼 둔 동안 나온 답변은 들어오지 않아요.", APP, { timeOut: 3500 });
        if (!off) catchUp();
        return render();
      }
      case "lab-reset": {
        const name = rec()?.name || "이 프리셋";
        const n = getSettings().samples.filter((x) => x.presetId === cur()).length;
        if (await Popup.show.confirm("↺ 새 실험 시작", `「${esc(name)}」의 답변 기록 ${n}개, 버전 ${versions().length}개, 분석·평가를 확장에서만 비워요.<br><br><b>실리 채팅·프리셋은 하나도 안 지워져요.</b> 지금 프롬프트 상태가 새 v1이 되고, 지금 이후에 나온 답변부터 다시 쌓여요.<br><small>🔖 아직 안 고친 '다음에 고칠 것'은 남겨 둬요.</small>`) !== POPUP_RESULT.AFFIRMATIVE) return;
        await busy("새 실험 준비 중…", async () => {
          await resetLab(cur());
          state.sel = null;
          state.view = null;
          state.full = {};
          state.openRows = /* @__PURE__ */ new Set();
          state.solo = null;
          state.freshReply = true;
          state.reroll = null;
          toastr.success("새 실험을 시작했어요. 실리 쪽은 그대로예요.", APP, { timeOut: 2500 });
        });
        if (state.tab === "reroll" || state.tab === "solo") loadReroll();
        return render();
      }
      case "todo-add":
        return addTodo(el.closest(".kpl-todo-add"));
      case "todo-done": {
        const t = todos().find((y) => y.id === id);
        if (t) {
          t.done = !t.done;
          save();
        }
        return render();
      }
      case "todo-del": {
        const s2 = getSettings();
        s2.todos[cur()] = todos().filter((y) => y.id !== id);
        save();
        return render();
      }
      case "todo-from-reply": {
        const text = await Popup.show.input("🔖 다음에 고칠 것", "이 답변에서 문제라고 느낀 걸 적어 둬요. 편집 탭 맨 위에 쌓여요.", "");
        if (!text?.trim()) return;
        const st = !id && soloTarget();
        const from = id || st && sampleByText(st.msgId, st.text)?.id || null;
        todos().push({ id: `t${Date.now().toString(36)}`, text: text.trim(), sid: null, at: Date.now(), done: false, from });
        save();
        toastr.success("편집 탭 🔖 목록에 적어 뒀어요.", APP, { timeOut: 2e3 });
        return render();
      }
      case "solo-pick": {
        if (state.reroll) state.reroll.soloPick = Number(el.dataset.v);
        state.openRows.delete("solo-text");
        state.ask = "";
        return render();
      }
      case "solo-clear":
        state.solo = null;
        state.ask = "";
        return loadReroll();
      case "solo-sample": {
        const x = s.samples.find((y) => y.id === id);
        if (!x) return;
        const text = await fullText(x);
        const shown = await fullShown(x);
        state.solo = { chatId: x.chatId, msgId: x.msgId, text, shown: shown !== text ? shown : "", label: `${fmtTime(x.at)}${x.stars ? ` · ${"★".repeat(x.stars)}` : ""}` };
        state.tab = "solo";
        state.view = null;
        state.ask = "";
        state.openRows.delete("solo-text");
        return render();
      }
      case "eval-solo": {
        const t = soloTarget();
        if (!t) return;
        const smp = sampleByText(t.msgId, t.text);
        await busy("AI가 답변을 읽는 중…", async () => {
          const ev2 = await evaluateReply(t.chatId, t.text, smp?.presetId || cur());
          if (smp) {
            smp.eval = ev2;
            save();
          }
        });
        return;
      }
      case "solo-ai": {
        const t = soloTarget();
        if (!t) return;
        const smp = sampleByText(t.msgId, t.text);
        const v = smp && versionOf(smp.presetId, smp.versionId);
        await busy("AI가 지문을 분석하는 중…", async () => {
          let blocks = "";
          if (v) blocks = v.sections.filter((x) => x.en && !x.marker).map((x) => `- ${x.name}: ${cut(blob(x.h).replace(/\s+/g, " "), 300)}`).join("\n");
          else if (cur()) {
            try {
              blocks = (await readPreset(smp?.presetId || cur())).sections.filter((x) => x.en && !x.marker).map((x) => `- ${x.name}: ${cut(x.content.replace(/\s+/g, " "), 300)}`).join("\n");
            } catch {
            }
          }
          const card = await characterCard(t.chatId).catch(() => "");
          const ctx = `[켜져 있는 프롬프트 블록]
${blocks || "(모름)"}

[캐릭터 카드]
${cut(card || "(없음)", 2500)}

[답변]
${cut(t.text, 4e3)}`;
          const text = await askAI(SOLO_SYS, ctx, 1600);
          s.soloAI = s.soloAI || {};
          s.soloAI[hashText(t.text)] = { text: text.trim(), at: Date.now(), sys: SOLO_SYS, ctx, qa: [] };
          const keys = Object.keys(s.soloAI);
          if (keys.length > 30) for (const k of keys.slice(0, keys.length - 30)) delete s.soloAI[k];
          state.ask = "";
          save();
        });
        return;
      }
      case "solo-ask": {
        const t = soloTarget();
        return t && askFollowUp(getSettings().soloAI?.[hashText(t.text)]);
      }
      case "del-solo-ai": {
        const t = soloTarget();
        if (!t || await Popup.show.confirm("분석 지우기", "이 지문 분석과 이어서 한 질문·답을 지울까요?") !== POPUP_RESULT.AFFIRMATIVE) return;
        delete s.soloAI?.[hashText(t.text)];
        save();
        return render();
      }
      case "reroll-ai": {
        const r = state.reroll;
        const [A, B] = [r.swipes[r.pick[0]], r.swipes[r.pick[1]]];
        const sa = sampleByText(r.msgId, A.content);
        const sb = sampleByText(r.msgId, B.content);
        const va = sa && versionOf(sa.presetId, sa.versionId);
        const vb = sb && versionOf(sb.presetId, sb.versionId);
        const tag = (smp, v) => `${smp.presetId !== sa?.presetId || smp.presetId !== sb?.presetId ? `프리셋 「${pName(smp.presetId)}」 ` : ""}${vLabel(v)}`;
        const promptInfo = va && vb ? sa.presetId === sb.presetId && va.id === vb.id ? `두 답변 모두 같은 프롬프트 버전(${vLabel(va)})으로 생성됨. 프롬프트 차이는 없음.` : `A는 ${tag(sa, va)}, B는 ${tag(sb, vb)}로 생성됨. A → B 프롬프트 차이:
${spanText(sa, va, sb, vb)}` : "어느 답변이 어떤 프롬프트 버전으로 나왔는지 기록이 없음.";
        const used = vb || va;
        const enabled = used ? used.sections.filter((x) => x.en && !x.marker).map((x) => `- ${x.name}: ${cut(blob(x.h).replace(/\s+/g, " "), 160)}`).join("\n") : "";
        await busy("AI가 두 답변을 비교하는 중…", async () => {
          const sys = REROLL_SYS;
          const ctx = `[프롬프트 정보]
${promptInfo}

[켜져 있는 블록 요약]
${enabled || "(모름)"}

[A]
${cut(A.content, 2500)}

[B]
${cut(B.content, 2500)}`;
          const text = await askAI(sys, ctx);
          s.rerollAI = s.rerollAI || {};
          s.rerollAI[`${r.msgId}:${r.pick.join("-")}`] = { text: text.trim(), at: Date.now(), sys, ctx, qa: [] };
          state.ask = "";
          const keys = Object.keys(s.rerollAI);
          if (keys.length > 30) for (const k of keys.slice(0, keys.length - 30)) delete s.rerollAI[k];
          save();
        });
        return;
      }
      case "reroll-ask": {
        const r = state.reroll;
        return askFollowUp(s.rerollAI?.[`${r.msgId}:${r.pick.join("-")}`]);
      }
      case "snap": {
        const note = await Popup.show.input("📸 지금 상태 저장", "메모를 남겨 두면 왜 바꿨는지 기억하기 쉬워요. (비워도 돼요)", "");
        if (note === null) return;
        await busy("저장 중…", async () => {
          const before = versions().length;
          const v = await snapshot(cur(), { reason: "manual", note: note.trim() });
          toastr[versions().length > before ? "success" : "info"](versions().length > before ? `${vLabel(v)}로 저장했어요.` : `바뀐 게 없어서 ${vLabel(v)} 그대로예요.`, APP);
        });
        return;
      }
      case "ver":
        state.view = { kind: "ver", id };
        return render();
      case "back":
        state.view = null;
        return render();
      case "cmp-open":
        state.view = { kind: "cmp" };
        state.compare = null;
        return render();
      case "cmp-prev": {
        if (el.dataset.p && el.dataset.p !== cur()) await choosePreset(el.dataset.p);
        const vs = versions();
        const i = vs.findIndex((v) => v.id === id);
        state.tab = "versions";
        state.view = { kind: "cmp" };
        state.compare = { a: vs[i - 1]?.id, b: id };
        return render();
      }
      case "restore": {
        if (el.dataset.p && el.dataset.p !== cur()) await choosePreset(el.dataset.p);
        const v = versionOf(cur(), id);
        if (await Popup.show.confirm("↺ 복원", `실리 프리셋 「${esc(rec().name)}」을 ${vLabel(v)} 상태로 되돌릴까요?<br><small>지금 상태는 먼저 버전으로 저장해 둬요.</small>`) !== POPUP_RESULT.AFFIRMATIVE) return;
        await busy("복원 중…", async () => {
          const nv = await restore(cur(), id, (i, n) => {
            state.busy = `복원 중… ${i}/${n}`;
            render();
          });
          const chatId = activeChatId();
          if (el.dataset.p && chatId && await presetForChat(chatId).catch(() => null) !== cur()) applyToChat(cur());
          state.secs = null;
          state.drafts = {};
          state.view = null;
          loadSecs();
          toastr.success(`${vLabel(v)}로 되돌렸어요 (${vLabel(nv)}로 기록).`, APP);
        });
        return;
      }
      case "del-ver": {
        const v = versionOf(cur(), id);
        if (await Popup.show.confirm("버전 기록 지우기", `${samplesOf(id).length ? `${vLabel(v)} 기록과 연결된 답변 ${samplesOf(id).length}개를` : `${vLabel(v)} 기록을`} 지울까요? 실리 프리셋은 그대로예요.`) !== POPUP_RESULT.AFFIRMATIVE) return;
        const linked = samplesOf(id).filter((x) => x.source === "chat");
        if (linked.length && await Popup.show.confirm("답변도 실리에서 지울까요?", `이 버전으로 나온 답변 ${linked.length}개가 실리 채팅에 남아 있어요. 채팅에서도 지울까요?<br><small>취소하면 버전 기록만 지우고 채팅은 그대로 둬요.</small>`) === POPUP_RESULT.AFFIRMATIVE) {
          await busy("실리에서 지우는 중…", async () => {
            let n = 0;
            for (const x of linked.slice().sort((a, b) => b.at - a.at)) {
              try {
                if (await deleteReplyInMarinara(x.chatId, x.msgId, x.th) !== "gone") n++;
              } catch (err) {
                console.warn(LOG, err);
              }
            }
            toastr.success(`버전 기록과 채팅 답변 ${n}개를 지웠어요.`, APP, { timeOut: 2500 });
          });
        } else if (linked.length) ignoreReplies(linked);
        deleteVersion(cur(), id);
        state.view = null;
        return render();
      }
      case "export": {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([JSON.stringify(s, null, 1)], { type: "application/json" }));
        const d = /* @__PURE__ */ new Date();
        a.download = `promptlab-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 3e4);
        return;
      }
      case "rescue": {
        const info = getRescueInfo();
        if (!info) return;
        if (await Popup.show.confirm("줄기 전 기록으로 되돌리기", `${fmtTime(info.at)} 직전 기록(버전 ${info.v}개 · 답변 ${info.r}개)으로 바꿀까요?<br><small>지금 기록은 따로 남겨 둬서, 한 번 더 누르면 다시 돌아와요. 실리 프리셋은 그대로예요.</small>`) !== POPUP_RESULT.AFFIRMATIVE) return;
        if (!await applyRescue()) {
          toastr.error("남겨 둔 기록을 못 읽었어요.", APP);
          return;
        }
        getSettings();
        state.secs = null;
        state.view = null;
        state.full = {};
        toastr.success("되돌렸어요.", APP, { timeOut: 2500 });
        refreshPresets();
        return render();
      }
      case "fab-reset":
        s.fabPos = null;
        s.fabHidden = false;
        save();
        placeFab();
        return render();
    }
  }
  async function onChange(ev) {
    const t = ev.target;
    const s = getSettings();
    if (t.dataset.toggle) {
      const sid = t.dataset.toggle;
      const x = state.secs?.find((y) => y.sid === sid);
      if (!x) return;
      const en = t.checked;
      await busy(en ? "켜는 중…" : "끄는 중…", async () => {
        await saveBlock(cur(), sid, { enabled: en }, `${x.name} ${en ? "켬" : "끔"}`);
        x.en = en;
        touchRecent(sid);
        save();
      });
      return;
    }
    if (t.matches("[data-todo-blk]")) {
      state.todoBlk = t.value;
      return;
    }
    if (t.matches("[data-bname]")) {
      const x = state.secs?.find((y) => y.sid === t.dataset.bname);
      const name = t.value.replace(/\s+/g, " ").trim();
      state.bname = null;
      if (!x) return;
      if (!name) {
        t.value = x.name;
        return toastr.info("이름은 비워 둘 수 없어요.", APP);
      }
      if (name !== x.name) await saveBlockMeta(x.sid, { name });
      return;
    }
    if (t.dataset.sel) {
      const k = t.dataset.sel;
      if (k === "preset") return choosePreset(t.value, { apply: true });
      if (k === "cmp-pa") {
        state.compare = { ...state.compare, pa: t.value, a: null };
      }
      if (k === "cmp-a") state.compare.a = t.value;
      if (k === "cmp-b") state.compare.b = t.value;
      return render();
    }
    if (t.dataset.note) {
      const v = versionOf(cur(), t.dataset.note);
      if (v) {
        const { solved } = noteParts(v);
        v.note = t.value.trim();
        v.solved = solved;
        save();
      }
      return;
    }
    if (t.dataset.snote) {
      const x = s.samples.find((y) => y.id === t.dataset.snote);
      if (x) {
        x.note = t.value.trim();
        save();
      }
      return;
    }
    if (t.dataset.set) {
      const k = t.dataset.set;
      if (k === "fabShown") {
        s.fabHidden = !t.checked;
        placeFab();
      } else if (k === "autoEval") s.autoEval = t.checked;
      else s[k] = t.value;
      save();
      return render();
    }
  }
  var qTimer = null;
  var cntTimer = null;
  function onInput(ev) {
    var _a;
    const t = ev.target;
    if (ev.isComposing) return;
    if (t.matches("[data-todo-in]")) {
      ((_a = state).todoText || (_a.todoText = {}))[t.dataset.todoIn] = t.value;
      return;
    }
    if (t.matches("[data-q]")) {
      state.q = t.value;
      clearTimeout(qTimer);
      qTimer = setTimeout(render, 150);
      return;
    }
    if (t.matches("[data-edit]")) {
      const x = state.secs?.find((y) => y.sid === t.dataset.edit);
      if (!x) return;
      const d = draft(x);
      const was = d.text === d.orig;
      d.text = t.value;
      document.querySelectorAll(`#kpl-root .kpl-cp[data-id="${CSS.escape(x.sid)}"]`).forEach((b) => { b.disabled = !d.text; });
      clearTimeout(cntTimer);
      cntTimer = setTimeout(() => {
        const cnt = document.querySelector(`#kpl-root [data-cnt="${CSS.escape(x.sid)}"]`);
        if (cnt) cnt.textContent = fmtTok(tokens2(d.text));
        const tot = document.querySelector("#kpl-root [data-total]");
        if (tot) tot.innerHTML = totalLine();
        if (t.isConnected) fitEditor(t);
      }, 180);
      if (was !== (d.text === d.orig)) render();
      return;
    }
    if (t.matches("[data-bname]")) {
      state.bname = { sid: t.dataset.bname, v: t.value };
      return;
    }
    if (t.matches("[data-memo]")) {
      const x = state.secs?.find((y) => y.sid === t.dataset.memo);
      if (x) draft(x).note = t.value;
      return;
    }
    if (t.matches("[data-ask]")) {
      state.ask = t.value;
      return;
    }
  }
  function openPopup() {
    let root = document.getElementById("kpl-root");
    if (!root) {
      root = document.createElement("div");
      root.id = "kpl-root";
      root.innerHTML = '<div class="kpl-backdrop" data-act="close"></div><div class="kpl-pop" role="dialog" aria-label="프롬프트 랩"></div>';
      document.body.appendChild(root);
      root.addEventListener("click", onClick);
      root.addEventListener("change", onChange);
      root.addEventListener("input", onInput);
      root.addEventListener("compositionend", onInput);
    }
    root.style.display = "";
    state.open = true;
    document.getElementById("kpl-fab")?.classList.add("hide");
    render();
    refreshPresets();
    (async () => {
      const pid = activeChatId() ? await presetForChat(activeChatId()).catch(() => null) : null;
      if (pid && pid !== cur()) {
        await choosePreset(pid);
        toastr.info("지금 채팅에서 쓰는 프리셋으로 열었어요.", APP, { timeOut: 2500 });
        return;
      }
      if (cur()) {
        snapshot(cur()).then(render).catch(() => {
        });
        if (!dirtyIds().length) loadSecs();
      }
      if (state.tab === "reroll" || state.tab === "solo") loadReroll();
      catchUp();
    })();
  }
  function closePopup() {
    state.open = false;
    const root = document.getElementById("kpl-root");
    if (root) root.style.display = "none";
    document.getElementById("kpl-fab")?.classList.remove("hide");
    flushSettings();
  }
  function paintFab() {
    const fab = document.getElementById("kpl-fab");
    if (fab) fab.dataset.theme = resolveTheme();
  }
  function placeFab() {
    let fab = document.getElementById("kpl-fab");
    const s = getSettings();
    if (s.fabHidden) {
      fab?.remove();
      return;
    }
    if (!fab) {
      fab = document.createElement("button");
      fab.id = "kpl-fab";
      fab.type = "button";
      fab.setAttribute("aria-label", "프롬프트 랩 열기");
      fab.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3h6"/><path d="M10 3v5.2L4.6 17.6A2.3 2.3 0 0 0 6.6 21h10.8a2.3 2.3 0 0 0 2-3.4L14 8.2V3"/><path d="M7.2 14h9.6"/></svg>';
      fab.setAttribute("aria-label", "프롬프트 랩 열기");
      document.body.appendChild(fab);
      let drag = null;
      fab.addEventListener("pointerdown", (ev) => {
        drag = { x: ev.clientX, y: ev.clientY, top: fab.getBoundingClientRect().top, moved: false };
        fab.setPointerCapture(ev.pointerId);
      });
      fab.addEventListener("pointermove", (ev) => {
        if (!drag) return;
        if (!drag.moved && Math.hypot(ev.clientX - drag.x, ev.clientY - drag.y) < 8) return;
        drag.moved = true;
        const h = fab.offsetHeight;
        fab.classList.add("drag");
        fab.style.top = `${Math.min(Math.max(4, drag.top + ev.clientY - drag.y), window.innerHeight - h - 4)}px`;
        fab.dataset.side = ev.clientX < window.innerWidth / 2 ? "left" : "right";
      });
      fab.addEventListener("pointerup", () => {
        if (!drag) return;
        const moved = drag.moved;
        drag = null;
        fab.classList.remove("drag");
        if (moved) {
          getSettings().fabPos = { y: fab.getBoundingClientRect().top / window.innerHeight, side: fab.dataset.side || "right" };
          save();
        } else openPopup();
      });
      fab.addEventListener("pointercancel", () => {
        drag = null;
        fab.classList.remove("drag");
      });
    }
    const p = s.fabPos;
    if (p && Number.isFinite(p.y)) {
      fab.style.top = `${Math.min(Math.max(4, p.y * window.innerHeight), window.innerHeight - 80)}px`;
      fab.dataset.side = p.side || (Number.isFinite(p.x) && p.x < 0.5 ? "left" : "right");
    } else {
      fab.style.top = "";
      fab.dataset.side = "right";
    }
    if (state.open) fab.classList.add("hide");
    paintFab();
  }
  document.addEventListener("toggle", (ev) => {
    const d = ev.target;
    if (d?.dataset?.dd && document.getElementById("kpl-root")?.contains(d)) {
      if (d.open) {
        state.ddOpen.add(d.dataset.dd);
        const e2 = state.drafts[d.dataset.dd];
        const body = d.querySelector(".kpl-dd-b");
        if (e2 && body) body.innerHTML = hunksHtml(e2.orig, e2.text);
      } else state.ddOpen.delete(d.dataset.dd);
    }
  }, true);
  function onKey(ev) {
    if (ev.target?.matches?.("#kpl-root [data-bname]")) {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        ev.target.blur();
      } else if (ev.key === "Escape") {
        const x = state.secs?.find((y) => y.sid === ev.target.dataset.bname);
        state.bname = null;
        if (x) ev.target.value = x.name;
        ev.target.blur();
      }
      if (ev.key === "Enter" || ev.key === "Escape") return;
    }
    if (state.open && ev.key === "Enter" && !ev.isComposing && ev.target?.matches?.("#kpl-root [data-todo-in]")) {
      ev.preventDefault();
      return addTodo(ev.target.closest(".kpl-todo-add"));
    }
    if (state.open && ev.key === "Escape" && !document.querySelector(".kpl-dlg-wrap")) closePopup();
  }
  var trackTimer = null;
  /* 실리 본체에서 리롤·생성해도 끝나는 순간을 잡아요: 생성 응답(스트림)이 끝나고도 완료 알림이 안 오면 직접 기록 */
  var genEventAt = /* @__PURE__ */ new Map();
  /* 생성 중 표시: 확장에서 누른 리롤이든 실리에서 누른 리롤이든 똑같이 */
  function setFabBusy(on) {
    document.getElementById("kpl-fab")?.classList.toggle("busy", !!on);
  }
  function genStart(chatId) {
    if (state.rerolling && state.rerolling.chatId === chatId) state.rerolling.started = true;
    else if (!state.rerolling) {
      const at = Date.now();
      state.rerolling = { chatId, at, started: true, native: true };
      setTimeout(() => {
        if (state.rerolling?.at === at) genEnd(chatId);
      }, 3e5);
    }
    setFabBusy(true);
    setTimeout(() => state.open && render(), 0);
  }
  function genEnd(chatId) {
    if (state.rerolling && state.rerolling.chatId === chatId) state.rerolling = null;
    setFabBusy(!!state.rerolling);
    if (state.open) render();
  }
  function watchGen(resP, chatId) {
    const t0 = Date.now();
    Promise.resolve(resP).then(async (r) => {
      if (!r?.ok) return genEnd(chatId);
      try {
        const rd = r.clone().body?.getReader();
        if (rd) for (; ; ) {
          const { done } = await rd.read();
          if (done) break;
        }
      } catch {
      }
      if (state.rerolling?.chatId === chatId) {
        state.rerolling = null;
        setFabBusy(false);
        if (state.open) render();
      }
      setTimeout(() => {
        if ((genEventAt.get(chatId) || 0) < t0) onGenerated({ detail: { chatId } });
      }, 1500);
    }).catch(() => genEnd(chatId));
  }
  function onGenerated(ev) {
    const chatId = ev?.detail?.chatId || activeChatId();
    if (chatId) genEventAt.set(chatId, Date.now());
    if (state.rerolling) state.rerolling = null;
    setFabBusy(false);
    state.solo = null;
    state.freshReply = true;
    if ((state.tab === "reroll" || state.tab === "solo") && state.open) setTimeout(loadReroll, 2500);
    if (!chatId) return;
    clearTimeout(trackTimer);
    trackTimer = setTimeout(() => {
      trackReply(chatId).then(() => {
        if (!state.open) return;
        if (state.tab === "reroll" || state.tab === "solo") loadReroll();
        else render();
      }).catch((err) => (diag(`답변 기록 실패: ${err?.message || err}`), console.warn(LOG, "track", err)));
    }, 1200);
  }
  var trTimer = null;
  async function start() {
    setSettingsModule(MODULE);
    setThemeResolver(resolveTheme);
    setAdoptHandler(() => {
      getSettings();
      placeFab();
      if (state.open) render();
    });
    await loadSettings(MODULE);
    getSettings();
    gcBlobs();
    placeFab();
    document.addEventListener("keydown", onKey);
    window.addEventListener("marinara:generation-complete", onGenerated);
    const origFetch = window.fetch;
    const hooked = function(input, init) {
      let after = null;
      try {
        const url = String(typeof input === "string" ? input : input?.url || "").split("#")[0];
        const path = url.split("?")[0].replace(/^https?:\/\/[^/]+/, "");
        const method = String(init?.method || input?.method || "GET").toUpperCase();
        if (method === "POST" && /\/api\/generate$/.test(path) && typeof init?.body === "string") {
          const b = JSON.parse(init.body);
          if (b?.chatId && !b.impersonate && !guardedInits.has(init)) {
            const self = this;
            const init2 = { ...init };
            guardedInits.add(init2);
            return guardPreset(b.chatId).then(() => hooked.call(self, input, init2));
          }
          const want = b?.chatId ? appliedPreset.get(b.chatId) : null;
          if (want) {
            let body = init.body;
            let touched = false;
            for (const k of ["presetId", "promptPresetId"]) if (Object.hasOwn(b, k) && b[k] && b[k] !== want) {
              b[k] = want;
              touched = true;
            }
            if (touched) body = JSON.stringify(b);
            const args = [input, { ...init, body }];
            const self = this;
            if (b?.chatId && !b.impersonate) markSending(b.chatId);
            if (b?.chatId && !b.impersonate) genStart(b.chatId);
            const res0 = Promise.race([ensureAppliedPreset(b.chatId), sleep(2500)]).then(() => origFetch.apply(self, args));
            if (b?.chatId && !b.impersonate) watchGen(res0, b.chatId);
            return res0;
          }
          if (b?.chatId && !b.impersonate) markSending(b.chatId);
          if (b?.chatId && !b.impersonate) genStart(b.chatId);
        }
        let m;
        /* 실리에서 스와이프(리롤 답) 넘기기 · 고치기 → 리롤 분석 화면 새로 */
        if ((method === "PUT" || method === "PATCH" || method === "POST") && /\/api\/chats\/[^/]+\/messages\/[^/]+(\/(swipes|swipe|active-swipe)(\/.*)?)?$/.test(path) && !/\/api\/generate/.test(path)) {
          after = after || (() => (state.tab === "reroll" || state.tab === "solo" ? 0 : 1));
        }
        if ((method === "PATCH" || method === "PUT") && (m = path.match(/\/api\/chats\/([^/]+)$/)) && typeof init?.body === "string" && Date.now() - (globalThis.__kplSelfWriteAt || 0) > 1500) {
          try {
            const pb = JSON.parse(init.body);
            if (pb && Object.hasOwn(pb, "promptPresetId")) {
              appliedPreset.delete(decodeURIComponent(m[1]));
              appliedConn.delete(decodeURIComponent(m[1]));
            }
          } catch {
          }
        }
        if (method === "PUT" && (m = path.match(/\/api\/chats\/([^/]+)\/model$/))) {
          const c = decodeURIComponent(m[1]);
          after = () => {
            setTimeout(() => guardPreset(c, { reason: "model" }), 400);
            return 0;
          };
        } else if (method === "DELETE" && (m = path.match(/\/api\/chats\/([^/]+)\/messages\/([^/]+)\/swipes\/(?:others\/)?\d+$/))) {
          const [, c, id] = m;
          after = () => reconcileMessage(decodeURIComponent(c), decodeURIComponent(id));
        } else if (method === "DELETE" && (m = path.match(/\/api\/chats\/([^/]+)\/messages\/([^/]+)$/))) {
          const id = decodeURIComponent(m[2]);
          after = () => forgetMessages([id]);
        } else if (method === "POST" && /\/api\/chats\/[^/]+\/messages\/bulk-delete$/.test(path) && typeof init?.body === "string") {
          const ids = JSON.parse(init.body)?.messageIds || [];
          after = () => forgetMessages(ids);
        } else if (method === "DELETE" && (m = path.match(/\/api\/chats\/([^/]+)$/))) {
          const c = decodeURIComponent(m[1]);
          after = () => forgetChat(c);
        } else if (method !== "GET" && (m = path.match(/\/api\/prompts(?:\/([^/]+))?(?:\/.*)?$/)) && Date.now() - (globalThis.__kplSelfWriteAt || 0) > 1500) {
          const pid = m[1] && !/^(import|export-bulk|reorder)$/.test(m[1]) ? decodeURIComponent(m[1]) : null;
          const del = method === "DELETE" && pid && /\/api\/prompts\/[^/]+$/.test(path);
          after = () => {
            if (del) forgetPreset(pid);
            onPresetWrite(del ? null : pid);
            return 0;
          };
        }
      } catch {
      }
      let genChat = null;
      try {
        const u0 = String(typeof input === "string" ? input : input?.url || "").split(/[?#]/)[0];
        const m0 = String(init?.method || input?.method || "GET").toUpperCase();
        if (m0 === "POST" && /\/api\/generate$/.test(u0) && typeof init?.body === "string") {
          const b0 = JSON.parse(init.body);
          if (b0?.chatId && !b0.impersonate) genChat = b0.chatId;
        }
      } catch {
      }
      const res = origFetch.apply(this, arguments);
      if (genChat) watchGen(res, genChat);
      if (after) {
        Promise.resolve(res).then(async (r) => {
          if (!r?.ok) return;
          const n = await after();
          if (!state.open) return;
          state.full = {};
          if (state.tab === "reroll" || state.tab === "solo") loadReroll();
          else if (n) render();
        }).catch((err) => console.warn(LOG, "delete sync", err));
      }
      return res;
    };
    {
      const H = globalThis.__kplMarinara;
      const after = (n) => {
        if (!state.open) return;
        state.full = {};
        if (state.tab === "reroll" || state.tab === "solo") loadReroll();
        else if (n) render();
      };
      H.hooks.onStart = (c) => {
        markSending(c);
        genStart(c);
      };
      H.hooks.onEnd = (c) => {
        genEnd(c);
        onGenerated({ detail: { chatId: c } });
      };
      H.hooks.onSwiped = () => after(0);
      H.hooks.onDeleted = (c) => {
        if (!c) return;
        setTimeout(async () => {
          let n = 0;
          try {
            n += await reconcileChat(c);
            /* 지운 스와이프 확인은 이 채팅에서 기록이 있는 최근 메시지 20개까지만(긴 채팅에서 버벅이지 않게) */
            const ids = [...new Set(getSettings().samples.filter((x) => x.chatId === c).map((x) => x.msgId))].slice(-20);
            for (const id of ids) n += await reconcileMessage(c, id).catch(() => 0);
          } catch {
          }
          after(n);
        }, 600);
      };
      H.hooks.onEdited = (c, idx) => {
        if (!c || !Number.isFinite(idx)) return;
        setTimeout(() => {
          refreshEdited(c, idx).then(after).catch(() => {
          });
        }, 400);
      };
      H.hooks.onChat = () => {
        if (state.open) {
          state.full = {};
          catchUp();
          render();
        }
      };
      H.hooks.onPreset = () => {
        presetCache.list = null;
        onPresetWrite(null);
      };
      H.wireEvents();
      /* 실리 번역은 답변이 끝난 뒤 따로 붙어요: 랩이 열려 있을 때만 2초마다 바뀌었는지 보고 다시 그려요 */
      let trLast = "";
      trTimer = setInterval(() => {
        if (!state.open || document.visibilityState === "hidden" || !H.trSig) return;
        const sig = H.trSig();
        if (!sig || sig === trLast) return;
        const first = !trLast;
        trLast = sig;
        syncTr(activeChatId()).then((n) => {
          if (!state.open || first && !n) return;
          if (state.tab === "reroll" || state.tab === "solo") loadReroll();
          else if (n) render();
        }).catch(() => {
        });
      }, 2e3);
    }
    setTimeout(() => {
      const c = activeChatId();
      if (c) snapshotForChat(c);
    }, 3e3);
    const onResize = () => placeFab();
    window.addEventListener("resize", onResize);
    const onHide = () => {
      if (document.visibilityState === "hidden") flushNow();
    };
    const onLeave = () => flushNow();
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onLeave);
    window.__kkangtongPromptLab = { open: openPopup, close: closePopup };
    console.log(LOG, "loaded");
    return async () => {
      clearInterval(trTimer);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("marinara:generation-complete", onGenerated);
      if (window.fetch === hooked) window.fetch = origFetch;
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onLeave);
      /* 다른 확장을 깔 때 확장이 다시 실행돼요: 새로 뜨는 쪽이 최신 기록을 읽도록 기기 백업부터 바로 써 둬요 */
      flushNow();
      delete window.__kkangtongPromptLab;
      for (const x of ["kpl-root", "kpl-fab", "kpl-toasts"]) document.getElementById(x)?.remove();
      document.querySelectorAll(".kpl-dlg-wrap").forEach((x) => x.remove());
      await flushSettings();
    };
  }

  // 진입점
  var host = typeof marinara !== "undefined" ? marinara : null;
  globalThis.__kplMarinara = host;
  if (window.__kkangtongPromptLab) {
    console.warn("[프롬프트 랩] already running");
  } else {
    start().then((cleanup) => {
      if (typeof cleanup === "function") host?.onCleanup?.(cleanup);
    }).catch((err) => console.error("[프롬프트 랩] failed to start", err));
  }
})();
