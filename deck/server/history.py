#!/usr/bin/env python3
"""Read native local agent history without invoking agents. JSON-only stdin/stdout."""
import datetime
import json
import os
import pathlib
import re
import sqlite3
import sys
import urllib.parse

HOME = pathlib.Path.home()

_WRAPPER_RE = re.compile(r'<(USER_REQUEST|user_query)>\s*(.*?)\s*</\1>', re.S)
_META_BLOCK_RE = re.compile(
    r'<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE|system-reminder|user_info|environment_context|local-command-caveat|rules)>.*?</\1>',
    re.S | re.I,
)
_IMG_PATH_RE = re.compile(
    r'(?:file://)?((?:/(?:data|storage|sdcard|tmp|home|var|opt)/|~/)[^\s\'"<>()\[\]`]+\.(?:png|jpe?g|webp|gif|svg))',
    re.I,
)
_MAX_B64_IMAGE_LEN = 5_000_000


def db(p):
    c = sqlite3.connect('file:' + str(p) + '?mode=ro', uri=True, timeout=2)
    c.row_factory = sqlite3.Row
    return c


def parse_ts_ms(v):
    if isinstance(v, (int, float)):
        return int(v * 1000) if v < 1e12 else int(v)
    if isinstance(v, str) and v:
        s = v.strip().replace('Z', '+00:00')
        if s.startswith('0001-'):
            return 0
        try:
            # Handle nanoseconds (9 fractional digits) cleanly for Python <3.15
            if '.' in s:
                head, rest = s.split('.', 1)
                tz_idx = max(rest.find('+'), rest.find('-'))
                if tz_idx > 0:
                    frac, tz = rest[:tz_idx], rest[tz_idx:]
                else:
                    frac, tz = rest, ''
                s = f"{head}.{frac[:6]}{tz}"
            return int(datetime.datetime.fromisoformat(s).timestamp() * 1000)
        except Exception:
            return 0
    return 0


def content(v):
    if isinstance(v, str):
        return v
    if isinstance(v, list):
        parts = []
        for x in v:
            if isinstance(x, str):
                parts.append(x)
            elif isinstance(x, dict) and x.get('type') in ('text', 'input_text', 'output_text'):
                parts.append(str(x.get('text', '')))
        return '\n'.join(p for p in parts if p)
    return ''


def strip_user_tags(text):
    s = str(text or '').strip()
    m = _WRAPPER_RE.search(s)
    if m:
        return m.group(2).strip()
    s = _META_BLOCK_RE.sub('', s).strip()
    return s


def extract_image_paths(text):
    if not text:
        return []
    seen = set()
    out = []
    for m in _IMG_PATH_RE.finditer(str(text)):
        raw = urllib.parse.unquote(m.group(1)).rstrip('.,;:!?')
        p = os.path.expanduser(raw) if raw.startswith('~/') else raw
        if p in seen or '/.system_generated/' in p:
            continue
        try:
            if os.path.isfile(p):
                seen.add(p)
                out.append({'path': p, 'name': os.path.basename(p)})
        except OSError:
            pass
    return out


def extract_content_images(v):
    out = []
    if not isinstance(v, list):
        return out
    for part in v:
        if not isinstance(part, dict):
            continue
        typ = part.get('type')
        if typ == 'image':
            src = part.get('source') or {}
            if src.get('type') == 'base64':
                mt = str(src.get('media_type') or 'image/png')
                data = str(src.get('data') or '')
                if mt.startswith('image/') and data and len(data) <= _MAX_B64_IMAGE_LEN:
                    out.append({'dataUrl': f'data:{mt};base64,{data}', 'name': 'Bild'})
            elif src.get('type') == 'url' and isinstance(src.get('url'), str):
                out.append({'dataUrl': src['url'], 'name': 'Bild'})
        elif typ in ('localImage', 'imageView', 'input_image'):
            p = part.get('path') or part.get('image_url') or ''
            if isinstance(p, str):
                if p.startswith('data:image/') and len(p) <= _MAX_B64_IMAGE_LEN:
                    out.append({'dataUrl': p, 'name': 'Bild'})
                elif p.startswith('/') and os.path.isfile(p):
                    out.append({'path': p, 'name': os.path.basename(p)})
    return out


def merge_images(*groups):
    seen = set()
    out = []
    for g in groups:
        for item in (g or []):
            key = item.get('path') or (item.get('dataUrl') or '')[:120]
            if not key or key in seen:
                continue
            seen.add(key)
            out.append(item)
    return out


def unquote_arg(v):
    if not isinstance(v, str):
        return v
    s = v.strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            return json.loads(s)
        except ValueError:
            return s[1:-1]
    return s


def normalize_args(args):
    if isinstance(args, str):
        try:
            parsed = json.loads(args)
            if isinstance(parsed, dict):
                args = parsed
        except ValueError:
            return {'raw': args}
    if not isinstance(args, dict):
        return {}
    return {k: unquote_arg(v) for k, v in args.items()}


def short_line(s, limit=72):
    txt = ' '.join(str(s or '').strip().splitlines()[:1]).strip()
    return (txt[: limit - 1] + '…') if len(txt) > limit else txt


def summarize_tool(name, raw_args):
    n = str(name or 'Tool')
    nl = n.lower()
    args = normalize_args(raw_args)

    def pick(*keys):
        for k in keys:
            v = args.get(k)
            if isinstance(v, str) and v.strip():
                return v.strip()
        return ''

    if nl in ('read_file', 'read', 'view_file', 'view_file_outline', 'view_code_item'):
        p = pick('Path', 'file_path', 'path', 'AbsolutePath')
        base = os.path.basename(p) if p else ''
        return ('read', f'{base} gelesen' if base else 'Datei gelesen', p or base)

    if nl in ('edit_file', 'edit', 'multiedit', 'replace_file_content', 'multi_replace_file_content'):
        p = pick('Path', 'file_path', 'path', 'TargetFile')
        base = os.path.basename(p) if p else ''
        return ('edit', f'{base} bearbeitet' if base else 'Datei bearbeitet', p or base)

    if nl in ('write_file', 'write', 'write_to_file', 'notebookedit'):
        p = pick('Path', 'file_path', 'path', 'TargetFile')
        base = os.path.basename(p) if p else ''
        return ('edit', f'{base} erstellt' if base else 'Datei erstellt', p or base)

    if nl in ('run_command', 'bash', 'shell', 'commandexecution', 'exec_command'):
        summary = pick('toolSummary', 'description')
        cmd = pick('CommandLine', 'command', 'cmd')
        if summary:
            return ('cmd', short_line(summary), cmd or summary)
        if cmd:
            return ('cmd', short_line(cmd), cmd)
        return ('cmd', 'Befehl ausgeführt', '')

    if nl in ('grep', 'glob', 'grep_search', 'find_by_name', 'list_dir'):
        pat = pick('pattern', 'Pattern', 'Query', 'query', 'path', 'SearchPath', 'DirectoryPath')
        return ('search', f'Suche: {short_line(pat, 54)}' if pat else 'Dateisuche', pat)

    if nl in ('search_web', 'websearch', 'websearch', 'webfetch', 'read_url_content', 'web_search'):
        q = pick('query', 'Query', 'url', 'Url')
        return ('web', f'Web: {short_line(q, 56)}' if q else 'Websuche', q)

    if nl in ('invoke_subagent', 'agent', 'task'):
        role = pick('Role', 'description', 'TypeName', 'subagent_type')
        return ('agent', short_line(role, 60) if role else 'Subagent', pick('Prompt', 'prompt') or role)

    if nl in ('imageview', 'image_view'):
        p = pick('path', 'Path')
        return ('image', f'Bild: {os.path.basename(p)}' if p else 'Bild angesehen', p)

    first_val = ''
    for k, v in args.items():
        if isinstance(v, str) and v.strip():
            first_val = v.strip()
            break
    detail = json.dumps(args, ensure_ascii=False) if args else ''
    label = f'{n}: {short_line(first_val, 52)}' if first_val else n
    return ('tool', label, detail[:2000])


def index(agent, limit=150):
    out = []
    if agent == 'claude':
        proj_dir = HOME / '.claude' / 'projects'
        if proj_dir.is_dir():
            files = sorted(proj_dir.glob('*/*.jsonl'), key=lambda p: p.stat().st_mtime, reverse=True)[:limit]
            for p in files:
                title = ''
                cwd = ''
                sid = p.stem
                try:
                    with p.open(errors='ignore') as f:
                        for i, line in enumerate(f):
                            if i > 80:
                                break
                            try:
                                j = json.loads(line)
                            except ValueError:
                                continue
                            cwd = j.get('cwd') or cwd
                            if j.get('type') == 'user' and not j.get('isMeta'):
                                t = strip_user_tags(content(j.get('message', {}).get('content', '')))
                                if t and not t.startswith('<'):
                                    title = t[:140]
                                    break
                    out.append(dict(id=sid, title=title or sid, cwd=cwd or str(HOME), updated=int(p.stat().st_mtime * 1000), agent=agent))
                except OSError:
                    pass

    elif agent == 'codex':
        state_db = HOME / '.codex' / 'state_5.sqlite'
        if state_db.is_file():
            try:
                with db(state_db) as c:
                    for r in c.execute('select id,title,cwd,updated_at from threads order by updated_at desc limit ?', (limit,)):
                        out.append(dict(id=r['id'], title=r['title'] or r['id'], cwd=r['cwd'] or str(HOME), updated=parse_ts_ms(r['updated_at']), agent=agent))
            except sqlite3.Error:
                pass

    elif agent == 'antigravity':
        summary_db = HOME / '.gemini' / 'antigravity-cli' / 'conversation_summaries.db'
        if summary_db.is_file():
            try:
                with db(summary_db) as c:
                    q = """select conversation_id, title, preview, last_modified_time, workspace_uris, step_count
                           from conversation_summaries
                           where coalesce(parent_conversation_id, '') = '' and step_count > 0
                           order by last_modified_time desc limit ?"""
                    for r in c.execute(q, (limit,)):
                        cwd = str(HOME)
                        try:
                            uris = json.loads(r['workspace_uris'] or '[]')
                            if uris and isinstance(uris[0], str):
                                parsed = urllib.parse.urlparse(uris[0])
                                if parsed.scheme == 'file' and parsed.path:
                                    cwd = urllib.parse.unquote(parsed.path)
                        except Exception:
                            pass
                        title = (r['title'] or r['preview'] or r['conversation_id']).strip()[:140]
                        out.append(dict(
                            id=r['conversation_id'],
                            title=title,
                            cwd=cwd,
                            updated=parse_ts_ms(r['last_modified_time']),
                            agent=agent
                        ))
            except sqlite3.Error:
                pass

    elif agent == 'grok':
        sessions_root = HOME / '.grok' / 'sessions'
        if sessions_root.is_dir():
            summaries = list(sessions_root.glob('*/*/summary.json'))
            summaries.sort(key=lambda p: p.stat().st_mtime, reverse=True)
            for p in summaries[:limit]:
                try:
                    j = json.loads(p.read_text(errors='ignore'))
                    info = j.get('info', {})
                    sid = info.get('id') or p.parent.name
                    cwd = info.get('cwd') or str(HOME)
                    title = (j.get('title') or j.get('session_summary') or '').strip()
                    if not title:
                        ch = p.parent / 'chat_history.jsonl'
                        if ch.is_file():
                            with ch.open(errors='ignore') as f:
                                for i, line in enumerate(f):
                                    if i > 40:
                                        break
                                    try:
                                        m = json.loads(line)
                                    except ValueError:
                                        continue
                                    if m.get('type') == 'user' and not m.get('synthetic_reason'):
                                        t = strip_user_tags(content(m.get('content', '')))
                                        if t and not t.startswith('<'):
                                            title = t[:140]
                                            break
                    updated = parse_ts_ms(j.get('updated_at')) or int(p.stat().st_mtime * 1000)
                    out.append(dict(id=sid, title=title or sid, cwd=cwd, updated=updated, agent=agent))
                except Exception:
                    pass
    return out


def messages(agent, sid):
    result = []
    usage = {}

    def add(role, text, **kw):
        text = str(text or '').strip()
        images = kw.get('images')
        if not images:
            kw.pop('images', None)
        if text or images:
            item = dict(id=str(len(result)), role=role, text=text)
            for k, v in kw.items():
                if v is not None and v != '':
                    item[k] = v
            result.append(item)

    if '/' in sid or '..' in sid or not sid:
        return dict(messages=[], usage={})

    if agent == 'claude':
        for p in (HOME / '.claude' / 'projects').glob('*/' + sid + '.jsonl'):
            for line in p.open(errors='ignore'):
                try:
                    j = json.loads(line)
                except ValueError:
                    continue
                if j.get('type') not in ('user', 'assistant') or j.get('isMeta'):
                    continue
                m = j.get('message', {})
                role = m.get('role', j['type'])
                v = m.get('content', [])
                if isinstance(v, str):
                    txt = strip_user_tags(v) if role == 'user' else v
                    imgs = extract_image_paths(txt)
                    add(role, txt, time=j.get('timestamp'), images=imgs)
                else:
                    user_texts = []
                    user_imgs = []
                    for part in v:
                        if not isinstance(part, dict):
                            continue
                        typ = part.get('type')
                        if typ == 'text':
                            raw = part.get('text', '')
                            if role == 'user':
                                cleaned = strip_user_tags(raw)
                                if cleaned:
                                    user_texts.append(cleaned)
                                    user_imgs.extend(extract_image_paths(cleaned))
                            else:
                                add(role, raw, time=j.get('timestamp'), images=extract_image_paths(raw))
                        elif typ == 'image':
                            imgs = extract_content_images([part])
                            if role == 'user':
                                user_imgs.extend(imgs)
                            elif imgs:
                                add('media', '', images=imgs)
                        elif typ == 'thinking':
                            add('reasoning', part.get('thinking', ''), summary='Gedacht')
                        elif typ == 'tool_use':
                            kind, summary, detail = summarize_tool(part.get('name', 'Tool'), part.get('input', {}))
                            add('tool', detail or summary, name=part.get('name', 'Tool'), summary=summary, kind=kind)
                        elif typ == 'tool_result':
                            rc = part.get('content', '')
                            rtxt = content(rc)
                            rimgs = merge_images(extract_content_images(rc), extract_image_paths(rtxt))
                            if rimgs:
                                add('media', '', images=rimgs)
                            if part.get('is_error') and rtxt:
                                add('tool', rtxt[:1200], name='Fehler', summary=short_line(rtxt, 64), kind='error', status='error')
                    if role == 'user' and (user_texts or user_imgs):
                        add('user', '\n\n'.join(user_texts), time=j.get('timestamp'), images=merge_images(user_imgs))
                if m.get('usage'):
                    usage = {**usage, **m['usage'], 'model': m.get('model', '')}
            break

    elif agent == 'codex':
        state_db = HOME / '.codex' / 'state_5.sqlite'
        row = None
        if state_db.is_file():
            try:
                with db(state_db) as c:
                    row = c.execute('select rollout_path from threads where id=?', (sid,)).fetchone()
                    meta = c.execute('select model,tokens_used,reasoning_effort from threads where id=?', (sid,)).fetchone()
                    if meta:
                        usage = dict(meta)
            except sqlite3.Error:
                pass
        hist_db = HOME / '.codex' / 'thread_history_1.sqlite'
        rows = []
        if hist_db.is_file():
            try:
                with db(hist_db) as c:
                    rows = c.execute('select item_json from thread_items where thread_id=? order by rollout_ordinal', (sid,)).fetchall()
            except sqlite3.Error:
                rows = []
        if rows:
            for r in rows:
                p = json.loads(r[0])
                t = p.get('type')
                if t == 'userMessage':
                    rc = p.get('content', [])
                    txt = strip_user_tags(content(rc))
                    imgs = merge_images(extract_content_images(rc), extract_image_paths(txt))
                    add('user', txt, images=imgs)
                elif t == 'agentMessage':
                    txt = p.get('text', '')
                    add('assistant', txt, images=extract_image_paths(txt))
                elif t == 'reasoning':
                    add('reasoning', '\n'.join(str(x) for x in p.get('summary', [])), summary='Gedacht')
                elif t == 'commandExecution':
                    cmd = str(p.get('command', ''))
                    out_txt = str(p.get('aggregatedOutput', ''))
                    add('tool', (cmd + '\n' + out_txt[:1500]).strip(), name='Terminal', summary=short_line(cmd) or 'Befehl ausgeführt', kind='cmd', status=p.get('status'))
                    imgs = extract_image_paths(out_txt)
                    if imgs:
                        add('media', '', images=imgs)
                elif t == 'mcpToolCall':
                    kind, summary, detail = summarize_tool(p.get('tool', 'MCP'), p.get('arguments', {}))
                    res_str = json.dumps(p.get('result', {}), ensure_ascii=False)
                    add('tool', detail or summary, name=p.get('tool', 'MCP'), summary=summary, kind=kind, status=p.get('status'))
                    imgs = extract_image_paths(res_str)
                    if imgs:
                        add('media', '', images=imgs)
                elif t == 'fileChange':
                    changes = p.get('changes', [])
                    names = [os.path.basename(c.get('path', '')) for c in changes if isinstance(c, dict) and c.get('path')]
                    summary = (', '.join(names[:3]) + ('…' if len(names) > 3 else '') + ' bearbeitet') if names else 'Dateien bearbeitet'
                    add('tool', '\n'.join(c.get('path', '') for c in changes if isinstance(c, dict)) or summary, name='Dateiänderungen', summary=summary, kind='edit', status=p.get('status'))
                elif t == 'imageView':
                    ip = str(p.get('path', '')).strip()
                    if ip and os.path.isfile(ip):
                        add('media', '', images=[{'path': ip, 'name': os.path.basename(ip)}])
                    elif ip:
                        add('tool', ip, name='Bild', summary=f'Bild: {os.path.basename(ip)}', kind='image')
                elif t == 'webSearch':
                    q = str(p.get('query', ''))
                    add('tool', q, name='Websuche', summary=f'Web: {short_line(q, 56)}' if q else 'Websuche', kind='web')
                elif t == 'contextCompaction':
                    add('system', 'Kontext komprimiert', summary='Kontext komprimiert')
                else:
                    kind, summary, detail = summarize_tool(t or 'Tool', p)
                    add('tool', detail or summary, name=t or 'Tool', summary=summary, kind=kind)
            return dict(messages=result, usage=usage)
        if row and row[0] and os.path.isfile(row[0]):
            for line in open(row[0], errors='ignore'):
                try:
                    j = json.loads(line)
                except ValueError:
                    continue
                p = j.get('payload', {})
                t = p.get('type')
                if j.get('type') == 'response_item':
                    if t == 'message' and p.get('role') in ('user', 'assistant'):
                        rc = p.get('content', [])
                        raw_txt = content(rc)
                        txt = strip_user_tags(raw_txt) if p['role'] == 'user' else raw_txt
                        imgs = merge_images(extract_content_images(rc), extract_image_paths(txt))
                        add(p['role'], txt, images=imgs)
                    elif t in ('function_call', 'custom_tool_call'):
                        kind, summary, detail = summarize_tool(p.get('name', 'Tool'), p.get('arguments') or p.get('input', ''))
                        add('tool', detail or summary, name=p.get('name', 'Tool'), summary=summary, kind=kind)
                    elif t in ('function_call_output', 'custom_tool_call_output'):
                        otxt = content(p.get('output', ''))
                        imgs = extract_image_paths(otxt)
                        if imgs:
                            add('media', '', images=imgs)
                    elif t == 'reasoning':
                        add('reasoning', content(p.get('summary', [])), summary='Gedacht')
                elif j.get('type') == 'event_msg' and t == 'token_count':
                    usage = p.get('info') or usage
                elif j.get('type') == 'turn_context':
                    usage['model'] = p.get('model', '')

    elif agent == 'antigravity':
        tp = HOME / '.gemini' / 'antigravity-cli' / 'brain' / sid / '.system_generated' / 'logs' / 'transcript.jsonl'
        if tp.is_file():
            in_tok = 0
            out_tok = 0
            has_structured_tools = False
            for line in tp.open(errors='ignore'):
                try:
                    j = json.loads(line)
                except ValueError:
                    continue
                t = j.get('type')
                if t == 'USER_INPUT':
                    clean = strip_user_tags(j.get('content', ''))
                    imgs = extract_image_paths(clean)
                    add('user', clean, time=j.get('created_at'), images=imgs)
                elif t == 'PLANNER_RESPONSE':
                    if j.get('thinking'):
                        add('reasoning', j.get('thinking', ''), summary='Gedacht')
                    tool_calls = j.get('tool_calls') or []
                    if tool_calls:
                        has_structured_tools = True
                        for tc in tool_calls:
                            if not isinstance(tc, dict):
                                continue
                            kind, summary, detail = summarize_tool(tc.get('name', 'Tool'), tc.get('args', {}))
                            add('tool', detail or summary, name=tc.get('name') or 'Tool', summary=summary, kind=kind)
                    if j.get('content'):
                        txt = str(j.get('content', ''))
                        add('assistant', txt, time=j.get('created_at'), images=extract_image_paths(txt))
                    if j.get('model'):
                        usage['model'] = j['model']
                    in_tok += int(j.get('input_tokens') or 0)
                    out_tok += int(j.get('output_tokens') or 0)
                elif t in ('GENERIC', 'TOOL_CALL', 'COMMAND_EXECUTION') and j.get('content'):
                    raw_c = str(j.get('content', ''))
                    imgs = extract_image_paths(raw_c)
                    if imgs:
                        add('media', '', images=imgs)
                    if t != 'GENERIC' and not has_structured_tools:
                        add('tool', raw_c[:2000], name=j.get('tool_name') or 'Tool', summary=j.get('tool_name') or 'Aktion', status=j.get('status'))
            if in_tok or out_tok:
                usage['input_tokens'] = in_tok
                usage['output_tokens'] = out_tok

    elif agent == 'grok':
        sessions_root = HOME / '.grok' / 'sessions'
        for session_dir in sessions_root.glob('*/' + sid):
            summary_path = session_dir / 'summary.json'
            if summary_path.is_file():
                try:
                    sm = json.loads(summary_path.read_text(errors='ignore'))
                    if sm.get('current_model_id'):
                        usage['model'] = sm['current_model_id']
                except Exception:
                    pass
            ch = session_dir / 'chat_history.jsonl'
            if ch.is_file():
                for line in ch.open(errors='ignore'):
                    try:
                        j = json.loads(line)
                    except ValueError:
                        continue
                    typ = j.get('type') or j.get('role')
                    if typ == 'system' or j.get('synthetic_reason'):
                        continue
                    if typ == 'user':
                        raw_c = j.get('content', '')
                        txt = strip_user_tags(content(raw_c))
                        imgs = merge_images(extract_content_images(raw_c), extract_image_paths(txt))
                        if (txt and not txt.startswith('<system-reminder>')) or imgs:
                            add('user', txt, images=imgs)
                    elif typ == 'reasoning':
                        sums = j.get('summary') or []
                        if isinstance(sums, list):
                            rtxt = '\n'.join(
                                str(x.get('text', '')) if isinstance(x, dict) else str(x)
                                for x in sums
                            ).strip()
                        else:
                            rtxt = str(sums)
                        if rtxt:
                            add('reasoning', rtxt, summary='Gedacht')
                    elif typ == 'assistant':
                        if j.get('reasoning') or j.get('thinking'):
                            add('reasoning', j.get('reasoning') or j.get('thinking'), summary='Gedacht')
                        raw_c = j.get('content', '')
                        if isinstance(raw_c, list):
                            for part in raw_c:
                                if not isinstance(part, dict):
                                    continue
                                pt = part.get('type')
                                if pt in ('text', 'output_text'):
                                    txt = part.get('text', '')
                                    add('assistant', txt, images=extract_image_paths(txt))
                                elif pt in ('thinking', 'reasoning'):
                                    add('reasoning', part.get('thinking') or part.get('text', ''), summary='Gedacht')
                                elif pt in ('tool_use', 'tool_call'):
                                    kind, summary, detail = summarize_tool(part.get('name', 'Tool'), part.get('input') or part.get('arguments') or {})
                                    add('tool', detail or summary, name=part.get('name', 'Tool'), summary=summary, kind=kind)
                        else:
                            txt = str(raw_c)
                            add('assistant', txt, images=extract_image_paths(txt))
                    elif typ in ('tool', 'tool_result'):
                        raw_c = j.get('content', '')
                        rtxt = content(raw_c)
                        imgs = merge_images(extract_content_images(raw_c), extract_image_paths(rtxt))
                        if imgs:
                            add('media', '', images=imgs)
            break

    return dict(messages=result, usage=usage)


def main(req):
    agent = req.get('agent')
    if agent in ('shell', 'opencode', 'hermes', 'local'):  # Kein lokaler Agenten-Verlauf-Parser nötig
        if req.get('action') == 'index':
            return []
        return {'messages': [], 'usage': {}, 'pagination': {'before': 0, 'total': 0}}
    if agent not in ('antigravity', 'claude', 'codex', 'grok'):
        raise ValueError('Invalid agent')
    if req.get('action') == 'index':
        return index(agent)
    out = messages(agent, str(req.get('id', '')))
    total = len(out['messages'])
    end = min(total, max(0, int(req.get('before', total))))
    limit = max(1, min(1000, int(req.get('limit', 300))))
    start = max(0, end - limit)
    out['messages'] = out['messages'][start:end]
    out['pagination'] = {'before': start, 'total': total}
    return out


if __name__ == '__main__':
    try:
        print(json.dumps(main(json.load(sys.stdin)), ensure_ascii=False))
    except Exception as e:
        print(json.dumps({'error': type(e).__name__, 'messages': [], 'usage': {}}))
