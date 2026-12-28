"""Shared, hot-reloaded API settings. No GUI, third-party imports or network on import."""
import ast
import copy
import datetime
import errno
import hashlib
import http.client
import io
import json
import math
import os
from pathlib import Path
import re
import select
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from tools.api_manager import model_protocol as protocol
from tools.common_manager import atomic_write_json

ROOT = Path(__file__).resolve().parents[2]
FEATURES = {
    'chat': ('内置对话', '阅读器顶部的对话窗口，支持文字和图片。', '对话'),
    # 对话窗口的第二供应商：本项的主要模型与额外模型会并入对话框的模型菜单，
    # 选中这些模型时整组改用本项的接口、Key、温度、超时、代理与备用模型；提示词留空则沿用「内置对话」。
    'chat_gemini': ('内置对话 · Gemini', '对话窗口模型菜单里的 Gemini 选项。这里的主要模型和额外模型会出现在对话框的模型菜单中，选中后改走本项的接口与 Key；提示词留空时沿用「内置对话」的提示词。', '对话'),
    'dictionary': ('单词 / 短语词典', '框选文字或通过顶栏左侧下拉按钮查词，支持结果页内点击英文词跳转历史页。', '翻译'),
    'translation': ('整句 / 段落翻译', '框选后的整句、整段翻译。', '翻译'),
    'typo_check': ('文本块错别字检查', '检查文本块批注中的错别字与英文拼写错误，仅标注疑似错字，不干涉公式、语法或表达风格。', '校对'),
    'formula_image': ('图片公式识别', '识图、粘贴图片与框选 PDF 公式的默认模型，支持多行对齐公式（aligned）与交换图 TikZ（tikzcd/tikzpicture）识别。', '视觉'),
    'formula_handwriting': ('手写 / 手机识别', '编辑框内的电脑手写与手机手写识别共用的默认接口、Key、模型与调用参数，支持多行对齐公式与交换图 TikZ 识别。', '视觉'),
    'formula_whiteboard': ('白板 / 草稿本识别', '独立手写白板与右侧无界草稿本「转 LaTeX」共用的接口、Key、模型与段落识别提示词，支持多行对齐公式与交换图 TikZ 识别。', '视觉'),
    # 第二模型不是只换接口：formula_bridge._apply_engine 会把本项的整组配置覆盖到默认识别项上，
    # 温度、超时、输出上限、思考、代理、备用模型都跟着换，只有提示词留空时才保留默认项的提示词。
    'formula_alt': ('公式识别 · 第二模型', '按下编辑框公式面板或独立手写白板的「第二模型」后，接口、Key、模型与调用参数（温度、超时、输出上限、思考、代理、备用模型）整组改用此项。白板使用「白板 / 草稿本识别」的段落提示词。', '视觉'),
    'page_grid': ('页面自动分格', '纯图片 PDF 页面的文字行识别与高精度框选定位，支持长页自动分片并发、流式防超时与失败自动重试。', '视觉'),
}
COMMON = dict(base_url='', api_key='', key_source='', model='', fallback_model='',
              models=[], temperature=None, timeout=60, max_tokens=0,
              thinking='disabled', proxy='', prompt='', web_search=False)
_LOCK = threading.RLock()

THINKING_MODES = protocol.MODES
THINKING_ACTIVE_MODES = protocol.ACTIVE_MODES

PAGE_GRID_PROMPT = (
    '你是一个高精度教材与学术文献版面文字识别专家。输入图片为 PDF 页面（或页面的水平分片），其中每一行待识别文字的左侧或行框旁已标注了编号（如 [1]、[2]、[3]…）。\n'
    '请直接快速、严格按照编号顺序逐行输出对应红框内的文字内容，不要反复推演或漏行、串号，要求：\n'
    '1. 每行一条，严格使用格式：[编号] 文字内容（例如：[1] 第一章 函数与极限）。\n'
    '2. 为了使识别出的文字在页面上与原图字形 1:1 精确对齐以便框选，数学符号、希腊字母、上下标请直接输出对应的 Unicode 字符（如 α β γ θ λ μ π σ φ ω Δ Σ Ω ∫ ∑ ∂ ∇ √ ∞ ≤ ≥ ≠ ≈ ∈ ∉ ⊂ ⊆ ∪ ∩ ∀ ∃ → ⇒ ⇔ × ÷ ± ² ³），不要展开为冗长的 LaTeX 命令（如不要写 \\alpha、\\int）。\n'
    '3. 忠实还原原文的中英文、数字、标点与词间空格，不翻译、不解释、不跨行合并；若某编号框内无文字，仅输出 [编号]。\n'
    '4. 只输出编号行列表本身，不要输出 Markdown 代码块围栏或任何额外说明。'
)

TYPO_CHECK_PROMPT = (
    '你是一个极其克制的错别字与拼写检查助手，专门审查文本块批注中的错别字与英文拼写错误。\n'
    '审查范围（严格遵守）：\n'
    '1. 只检查明确疑似的错别字（中文同音/形近错字、错词、明显漏字或误重复字）和英文单词拼写错误。\n'
    '2. 其余方面一律不管：绝不要评价或修改语法、语病、表达通顺度、用词风格、标点习惯、排版换行、术语简称，以及数学/物理/专业逻辑是否正确。\n'
    '3. 忽略所有 LaTeX 数学公式命令、变量符号与 TikZ 绘图代码（如 $...$、$$...$$、\\(...\\)、\\[...\\]、\\begin{...}...\\end{...} 中的命令与符号）；'
    '仅检查普通自然语言文字（以及 \\text{...} 内的自然语言文字）中的错别字或拼写错误。\n'
    '4. 拿不准的专业术语、人名、缩写或口语简写宁可不报，宁缺毋滥。\n\n'
    '严格只输出一个 JSON 对象，不要输出任何 JSON 之外的文字，不要用 ``` 代码块包裹：\n'
    '{"issues":[{"wrong":"原文中出错的精确子串","suggestion":"建议修改为","context":"包含wrong的简短原文片段"}]}\n\n'
    '字段要求：\n'
    '- 若未发现错别字或拼写错误，返回：{"issues":[]}\n'
    '- wrong 必须是原文中逐字逐字符完全一致的连续子串，尽量精简到出错的字词本身（如 1~4 个汉字或单个拼错的英文单词），不要把整句放进 wrong。\n'
    '- suggestion 只写最直接的正确字词（不超过 15 字），不要写解释。\n'
    '- context 从原文原样截取包含该 wrong 的约 6~20 字符连续片段，用于在原文重复出现同一字词时精确定位。'
)

WHITEBOARD_PROMPT = r'''请忠实识别图片中的手写草稿，输出可直接渲染的相应段落文本、LaTeX 公式与 TikZ 图形代码。
要求：
1. 保留原有换行、段落和推导顺序，不补写、不解题、不解释。
2. 普通文字直接作为纯文本输出，用普通换行和空格排版，不要把整段文字包进数学环境，也不要在数学环境外使用 \\、\newline、\quad、\hspace 等排版命令。
3. 行内公式用 $...$，独立公式用 $$...$$。
4. 多行对齐公式、连续推导链、方程组或上下对齐的映射定义，必须合并在同一个 $$\begin{aligned} ... \end{aligned}$$ 环境中，用 & 指定对齐点、用 \\ 换行（例如映射定义写作：
$$\begin{aligned}
f : X &\to Y \\
x &\mapsto y
\end{aligned}$$），严禁拆成多个连续独立的 $$...$$ 导致上下错位。
5. 若草稿中包含交换图（节点与箭头组成的交换图表，含斜向/弯曲/双箭头或标签），直接输出标准的 \begin{tikzcd} ... \end{tikzcd} 代码（使用 \arrow[r, "f"]、\arrow[d, "g"'] 等标准 tikz-cd 语法，支持数学符号与中文标签）；若包含其他几何示意、坐标系或框图，直接输出 \begin{tikzpicture} ... \end{tikzpicture} 代码。TikZ 环境直接裸写，绝不要用 $ / $$ 包裹，绝不要写 \documentclass、\usepackage、\begin{document} 等导言区。
6. 不要使用 \(\)、\[\] 或 equation 环境包裹公式；不要输出 Markdown 代码块围栏。
7. 如果画面没有可识别内容，只输出：未检测到内容。'''

# Google AI Studio 的 OpenAI 兼容端点；Key 走 Authorization: Bearer，与 DeepSeek 调用方式一致。
# Gemini 的温度按具体型号自动处理；超时 180s，思考默认 high，代理默认跟随系统代理。
GEMINI_CHAT_DEFAULT = dict(COMMON, base_url='https://generativelanguage.googleapis.com/v1beta/openai',
                           model='gemini-4-argon', fallback_model='gemini-3.8-flash',
                           temperature=None, timeout=180, thinking='high', proxy='system')
WHITEBOARD_DEFAULT = dict(COMMON, base_url='https://open.bigmodel.cn/api/paas/v4',
                          key_source='formula_handwriting', model='glm-4.6v-flash',
                          fallback_model='glm-4v-flash', temperature=None,
                          timeout=60, thinking='disabled', prompt=WHITEBOARD_PROMPT)
PAGE_GRID_DEFAULT = dict(COMMON, base_url='https://open.bigmodel.cn/api/paas/v4',
                         key_source='formula_image', model='glm-4.6v-flash',
                         fallback_model='glm-4v-flash', temperature=None,
                         timeout=180, thinking='disabled', prompt=PAGE_GRID_PROMPT)
TYPO_CHECK_DEFAULT = dict(COMMON, base_url='https://api.deepseek.com',
                          api_key='', key_source='chat', model='deepseek-flash',
                          fallback_model='deepseek-v4-flash', temperature=None,
                          timeout=60, thinking='disabled', prompt=TYPO_CHECK_PROMPT)
# 后来新增的功能：旧 settings.json 里没有时按默认值补齐，避免整份配置因缺项被判为损坏。
ADDED_FEATURES = {
    'chat_gemini': GEMINI_CHAT_DEFAULT,
    'formula_whiteboard': WHITEBOARD_DEFAULT,
    'page_grid': PAGE_GRID_DEFAULT,
    'typo_check': TYPO_CHECK_DEFAULT,
}


def detect_model_family(model=None, base_url=None):
    return protocol.capabilities(model, base_url)['family']


def is_gemini_config(cfg, model=None):
    return detect_model_family(model=model or (cfg or {}).get('model'),
                               base_url=(cfg or {}).get('base_url')) == 'gemini'


class ConfigError(ValueError):
    pass


def config_path():
    return Path(os.environ.get('PDF_READER_API_CONFIG') or ROOT / '.api-manager' / 'settings.json')


def _read(path):
    try:
        return upgrade(json.loads(path.read_text(encoding='utf-8-sig')))
    except (OSError, ValueError) as exc:
        raise ConfigError('无法读取 API 配置，请在独立管理工具中检查或恢复备份。') from exc


def upgrade(doc):
    """Fill in features added after the file was written; leaves everything else untouched."""
    features = doc.get('features') if isinstance(doc, dict) else None
    if isinstance(features, dict):
        if 'formula_whiteboard' not in features:
            seed = copy.deepcopy(WHITEBOARD_DEFAULT)
            fh = features.get('formula_handwriting')
            if isinstance(fh, dict):
                for k in ('base_url', 'model', 'fallback_model', 'temperature', 'timeout', 'max_tokens', 'thinking', 'proxy'):
                    if k in fh:
                        seed[k] = copy.deepcopy(fh[k])
                seed['api_key'] = ''
                seed['key_source'] = fh.get('key_source') or 'formula_handwriting'
            features['formula_whiteboard'] = seed
        if 'page_grid' not in features:
            seed = copy.deepcopy(PAGE_GRID_DEFAULT)
            fi = features.get('formula_image')
            if isinstance(fi, dict):
                for k in ('base_url', 'model', 'fallback_model', 'temperature', 'timeout', 'thinking', 'proxy'):
                    if k in fi:
                        seed[k] = copy.deepcopy(fi[k])
                seed['api_key'] = ''
                seed['key_source'] = 'formula_image'
            features['page_grid'] = seed
        if 'typo_check' not in features:
            seed = copy.deepcopy(TYPO_CHECK_DEFAULT)
            chat_cfg = features.get('chat')
            if isinstance(chat_cfg, dict):
                for k in ('base_url', 'model', 'fallback_model', 'proxy'):
                    if k in chat_cfg and chat_cfg[k]:
                        seed[k] = copy.deepcopy(chat_cfg[k])
                chat_cap = protocol.capabilities(seed['model'], seed['base_url'])
                if 'disabled' in chat_cap['options']:
                    seed['thinking'] = 'disabled'
                elif chat_cfg.get('thinking') in chat_cap['options']:
                    seed['thinking'] = chat_cfg['thinking']
                else:
                    seed['thinking'] = 'omit'
                seed['api_key'] = ''
                seed['key_source'] = 'chat'
            features['typo_check'] = seed
        for fid, default in ADDED_FEATURES.items():
            features.setdefault(fid, copy.deepcopy(default))
        gemini = features.get('chat_gemini')
        if (isinstance(gemini, dict)
                and gemini.get('model') == 'gemini-3.8-flash'
                and gemini.get('fallback_model') == 'gemini-3.5-flash'
                and gemini.get('thinking') == 'omit'):
            gemini.update(
                model=GEMINI_CHAT_DEFAULT['model'],
                fallback_model=GEMINI_CHAT_DEFAULT['fallback_model'],
                temperature=GEMINI_CHAT_DEFAULT['temperature'],
                timeout=GEMINI_CHAT_DEFAULT['timeout'],
                thinking=GEMINI_CHAT_DEFAULT['thinking'],
            )
    return doc


def _literals(path):
    """Read old Python constants without executing the reader or its Windows setup."""
    values = {}
    def evaluate(node):
        if isinstance(node, ast.Name):
            return values[node.id]
        if isinstance(node, ast.Dict):
            return {evaluate(k): evaluate(v) for k, v in zip(node.keys, node.values)}
        if isinstance(node, (ast.List, ast.Tuple)):
            return [evaluate(n) for n in node.elts]
        return ast.literal_eval(node)
    for statement in ast.parse(path.read_text(encoding='utf-8-sig')).body:
        if isinstance(statement, ast.Assign):
            try:
                value = evaluate(statement.value)
            except (ValueError, TypeError, KeyError):
                continue
            for target in statement.targets:
                if isinstance(target, ast.Name):
                    values[target.id] = value
    return values


# 旧提示词里有一处与阅读器实际能力不符的说法：对话面板其实同时支持
# $...$ / $$...$$ / \(...\) / \[...\]（见 js/chat.js 的 tokenizeMath 与 KaTeX delimiters），
# 但旧文案写成「渲染器不支持 \( \) / \[ \]」。首次导入时改写这句，只保留「统一用 $ / $$」
# 的书写要求，避免管理中心显示过时信息；用户已自行改过的提示词不含这句，不受影响。
_LEGACY_PROMPT_FIXES = (
    ('不要使用 \\( \\) 或 \\[ \\] 这两种定界符（渲染器不支持）。',
     '为了让同一段回答里的定界符保持一致，请统一使用这两种写法，不要混用 \\( \\) 或 \\[ \\]。'),
)


def corrected_prompt(prompt):
    """把从旧常量导入的提示词里已过时的说法改成当前阅读器的实际情况。"""
    for outdated, current in _LEGACY_PROMPT_FIXES:
        prompt = prompt.replace(outdated, current)
    return prompt


def legacy_document():
    from app import defaults as old
    image = _literals(ROOT / 'tex' / 'latex_ocr.py')['DEFAULT_CONFIG']
    hand = _literals(ROOT / 'airtex' / 'core.py')['DEFAULT_CONFIG']
    for kind, cfg in [('tex', image), ('airtex', hand)]:
        path = ROOT / kind / 'config.json'
        if path.exists():
            cfg.update(_read(path))
    base = dict(COMMON, base_url=old.DEEPSEEK_BASE_URL, model=old.DEEPSEEK_MODEL,
                fallback_model=old.DEEPSEEK_FALLBACK_MODEL, proxy=old.PROXY, timeout=120)
    dictionary = dict(base, api_key=old.DEEPSEEK_API_KEY,
                      thinking='disabled' if old.DEEPSEEK_DISABLE_THINKING else 'omit',
                      prompt=old.ENTRY_PROMPT, web_search=old.ENABLE_WEB_SEARCH)
    chat = dict(base, api_key=old.CHAT_API_KEY,
                key_source='' if old.CHAT_API_KEY else 'dictionary',
                prompt=corrected_prompt(old.CHAT_SYSTEM_PROMPT), models=['deepseek-v4-pro'])
    def vision(cfg):
        return dict(COMMON, **{k: v for k, v in cfg.items() if k in COMMON})
    alt = dict(vision(image), **old.DEEPSEEK_VISION)
    alt.update(api_key='', key_source='chat', prompt='')
    wb = dict(vision(hand), api_key='', key_source='formula_handwriting', prompt=WHITEBOARD_PROMPT)
    grid = dict(vision(image), api_key='', key_source='formula_image',
                timeout=180, prompt=PAGE_GRID_PROMPT)
    typo_check = dict(base, api_key='', key_source='chat',
                      thinking='disabled' if old.DEEPSEEK_DISABLE_THINKING else 'omit',
                      timeout=60, prompt=TYPO_CHECK_PROMPT)
    return {'version': 1, 'revision': 'legacy', 'updated_at': '', 'features': {
        'chat': chat, 'chat_gemini': copy.deepcopy(GEMINI_CHAT_DEFAULT), 'dictionary': dictionary,
        'translation': dict(dictionary, api_key='', key_source='dictionary', prompt=old.SENTENCE_PROMPT),
        'typo_check': typo_check,
        'formula_image': vision(image), 'formula_handwriting': vision(hand),
        'formula_whiteboard': wb, 'formula_alt': alt,
        'page_grid': grid,
    }}


def default_prompts():
    """返回各项功能的默认内置提示词，供管理页面一键重置使用。"""
    doc = legacy_document()
    prompts = {fid: cfg.get('prompt', '') for fid, cfg in doc['features'].items()}
    prompts['formula_image'] = _literals(ROOT / 'tex' / 'latex_ocr.py')['DEFAULT_CONFIG'].get('prompt', '')
    if not prompts.get('chat_gemini'):
        prompts['chat_gemini'] = prompts.get('chat', '')
    # Empty means inherit the appropriate image/PC/phone template at call time.
    prompts['formula_handwriting'] = ''
    prompts['formula_alt'] = ''
    return prompts


def build_handwriting_prompt(cfg, mode, template, sources):
    text = str(cfg.get('prompt') or '').strip() or template.format(source=sources[mode])
    if cfg.get('enable_text'):
        text += ('\n8. 图片中如果出现了非公式的文字（题干、单位、说明），请一并识别：'
                 '中文用 \\text{...} 包在公式里，独立成句的纯文字原样输出。')
    return text


def prompt_preview(doc, fid, context=None):
    """Resolve the draft with the same mode-specific rules used by OCR."""
    features = doc['features']
    own = str(features[fid].get('prompt') or '')
    source = ''
    if fid == 'formula_whiteboard':
        stripped = own.strip()
        text = stripped or WHITEBOARD_PROMPT
        editable = own if stripped else WHITEBOARD_PROMPT
        if not stripped:
            source = '内置段落提示词'
        return dict(text=text, editable_text=editable, source=source, readonly=False)
    if fid == 'typo_check':
        stripped = own.strip()
        text = stripped or TYPO_CHECK_PROMPT
        editable = own if stripped else TYPO_CHECK_PROMPT
        if not stripped:
            source = '内置校对提示词'
        return dict(text=text, editable_text=editable, source=source, readonly=False)
    if not fid.startswith('formula_'):
        if fid == 'chat_gemini' and not own:
            own = str(features['chat'].get('prompt') or '')
            source = 'chat'
        text = own
        return dict(text=text, editable_text=text, source=source, readonly=False)
    context = context or ('pc' if fid == 'formula_handwriting' else 'image')
    if context not in ('image', 'pc', 'phone', 'whiteboard'):
        raise ConfigError('无效的识别场景。')
    if context == 'whiteboard':
        wb_own = str(features.get('formula_whiteboard', {}).get('prompt') or '').strip()
        text = wb_own or WHITEBOARD_PROMPT
        return dict(text=text, editable_text=text, source='formula_whiteboard', readonly=True)
    base_fid = 'formula_image' if context == 'image' else 'formula_handwriting'
    native = _literals(ROOT / ('tex/latex_ocr.py' if context == 'image' else 'airtex/core.py'))
    defaults = dict(native['DEFAULT_CONFIG'])
    path = ROOT / ('tex' if context == 'image' else 'airtex') / 'config.json'
    if path.exists():
        defaults.update(json.loads(path.read_text(encoding='utf-8-sig')))
    cfg = resolve(base_fid, defaults, doc)
    if fid == 'formula_alt' and own:
        cfg['prompt'] = own
    if not own:
        source = base_fid if fid == 'formula_alt' else '内置识别提示词'
    if context == 'image':
        text = cfg.get('prompt', '')
        editable = text
    else:
        text = build_handwriting_prompt(cfg, context, native['_PLACEHOLDER_PROMPT'], native['_PROMPT_SOURCE'])
        editable = build_handwriting_prompt(dict(cfg, enable_text=False), context, native['_PLACEHOLDER_PROMPT'], native['_PROMPT_SOURCE'])
    return dict(text=text, editable_text=editable, source=source, readonly=False)


def effective_prompt(doc, fid):
    return prompt_preview(doc, fid)['text']


def completion_url(base):
    base = base.strip().rstrip('/')
    return base if base.endswith('/chat/completions') else base + '/chat/completions'


def models_url(base):
    base = completion_url(base).removesuffix('/chat/completions')
    return base + '/models'


def _url(value, name, optional=False):
    if optional and not value:
        return
    try:
        url = urllib.parse.urlsplit(value)
        port = url.port
        valid = (url.scheme in ('http', 'https') and url.hostname and not url.username
                 and not url.password and not url.query and not url.fragment)
    except ValueError:
        valid = False
    if not valid or any(c.isspace() for c in value):
        raise ConfigError(name + '必须是 http(s) 地址，不能含用户名、密码、查询参数或片段。')


def validate(doc):
    if not isinstance(doc, dict) or doc.get('version') != 1:
        raise ConfigError('不支持的 API 配置版本。')
    if not isinstance(doc.get('revision'), str) or not isinstance(doc.get('updated_at'), str):
        raise ConfigError('API 配置缺少有效的版本信息。')
    features = doc.get('features')
    if not isinstance(features, dict) or set(features) != set(FEATURES):
        raise ConfigError('API 配置必须包含全部 %d 项功能。' % len(FEATURES))
    for fid, cfg in features.items():
        if not isinstance(cfg, dict) or set(cfg) != set(COMMON):
            raise ConfigError(FEATURES[fid][0] + '的配置字段不完整。')
        for field in ('base_url', 'api_key', 'key_source', 'model', 'fallback_model', 'proxy', 'prompt', 'thinking'):
            if not isinstance(cfg[field], str) or len(cfg[field]) > (40000 if field == 'prompt' else 4096):
                raise ConfigError('字段类型或长度不正确：' + field)
            if field != 'prompt' and any(ord(c) < 32 for c in cfg[field]):
                raise ConfigError('字段不能含控制字符：' + field)
        _url(cfg['base_url'], '接口地址')
        if cfg['proxy'] != 'system':
            _url(cfg['proxy'], '代理地址', optional=True)
        if not cfg['model'].strip():
            raise ConfigError(FEATURES[fid][0] + '的模型名称不能为空。')
        if cfg['thinking'] not in THINKING_MODES:
            raise ConfigError('思考模式无效。')
        for field, low, high in [('temperature', 0, 2), ('timeout', 1, 600), ('max_tokens', 0, 1000000)]:
            value = cfg[field]
            if field == 'temperature' and value is None:
                continue  # Auto: use the actual request model's official sampling policy.
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not low <= value <= high:
                raise ConfigError('%s 必须在 %s–%s 之间。' % (field, low, high))
        if int(cfg['max_tokens']) != cfg['max_tokens']:
            raise ConfigError('输出 token 上限必须为整数。')
        if not isinstance(cfg['web_search'], bool):
            raise ConfigError('联网工具开关必须为布尔值。')
        if not isinstance(cfg['models'], list) or len(cfg['models']) > 50 or any(
                not isinstance(m, str) or not m.strip() or len(m) > 200 or any(ord(c) < 32 for c in m) for m in cfg['models']):
            raise ConfigError('额外模型列表格式无效。')
        api_key_for(doc, fid)  # Validate references, including cycles.
    return doc


def api_key_for(doc, fid):
    seen = set()
    while True:
        if fid not in FEATURES or fid in seen:
            raise ConfigError('共用 Key 存在循环引用或引用了不存在的功能。')
        seen.add(fid)
        cfg = doc['features'][fid]
        if not isinstance(cfg, dict) or not isinstance(cfg.get('key_source'), str):
            raise ConfigError('Key 来源配置格式无效。')
        if not cfg.get('key_source'):
            return cfg.get('api_key', '')
        fid = cfg['key_source']


_DOC_CACHE_LOCK = threading.Lock()
_DOC_CACHE = None  # (resolved_path_str, st_mtime_ns, st_size, validated_doc)


def load_document():
    global _DOC_CACHE
    path = config_path()
    try:
        st = path.stat()
    except OSError:
        with _DOC_CACHE_LOCK:
            _DOC_CACHE = None
        return None
    path_key = os.path.normcase(str(path.resolve()))
    with _DOC_CACHE_LOCK:
        cached = _DOC_CACHE
        if cached is not None and cached[0] == path_key and cached[1] == st.st_mtime_ns and cached[2] == st.st_size:
            return copy.deepcopy(cached[3])
    validated = validate(_read(path))
    with _DOC_CACHE_LOCK:
        _DOC_CACHE = (path_key, st.st_mtime_ns, st.st_size, copy.deepcopy(validated))
    return validated


def recovery_document():
    """Expose a valid previous version for recovery, without masking a broken live file."""
    doc = validate(_read(config_path().with_suffix('.previous.json')))
    doc['revision'] = 'invalid:' + hashlib.sha256(config_path().read_bytes()).hexdigest()
    return doc


def resolve(fid, defaults, document=None):
    doc = document if document is not None else load_document()
    if doc is None:
        return dict(defaults)
    cfg = dict(defaults, **doc['features'][fid])
    cfg['api_key'] = api_key_for(doc, fid)
    # Empty vision / typo prompts preserve their built-in default prompt.
    if (fid.startswith('formula_') or fid in ('page_grid', 'typo_check')) and not cfg['prompt'].strip():
        cfg['prompt'] = defaults.get('prompt', '') or (
            WHITEBOARD_PROMPT if fid == 'formula_whiteboard'
            else PAGE_GRID_PROMPT if fid == 'page_grid'
            else TYPO_CHECK_PROMPT if fid == 'typo_check'
            else ''
        )
    return cfg


def _atomic_write(path, doc):
    global _DOC_CACHE
    atomic_write_json(path, doc, prefix='.settings-')
    with _DOC_CACHE_LOCK:
        _DOC_CACHE = None


def save_document(doc, expected_revision, backup=True):
    with _LOCK:
        current = load_document()
        revision = current['revision'] if current else 'legacy'
        if expected_revision != revision:
            raise ConfigError('配置已在另一个窗口中修改，请先重新加载再保存。')
        result = copy.deepcopy(validate(doc))
        result['revision'] = uuid.uuid4().hex
        result['updated_at'] = datetime.datetime.now().astimezone().isoformat(timespec='seconds')
        # Write the new primary config first so a Windows file-lock failure never corrupts .previous.json.
        _atomic_write(config_path(), result)
        if backup and current:
            try:
                _atomic_write(config_path().with_suffix('.previous.json'), current)
            except OSError:
                pass
        return result


def initialize():
    with _LOCK:
        doc = load_document()
        return doc if doc else save_document(legacy_document(), 'legacy', backup=False)


def public_document(doc):
    result = copy.deepcopy(doc)
    for fid, cfg in result['features'].items():
        own = cfg.get('api_key', '')
        cfg['has_own_key'] = bool(own)
        cfg['has_key'] = bool(api_key_for(doc, fid))
        cfg['resolved_key'] = api_key_for(doc, fid)

        # 真实生效的提示词与共用来源标记
        preview = prompt_preview(doc, fid)
        cfg['effective_prompt'] = preview['text']
        cfg['prompt_source'] = preview['source']
    return result


def merge_public(incoming, current):
    if not isinstance(incoming, dict) or not isinstance(incoming.get('features'), dict):
        raise ConfigError('无效的配置。')
    doc = upgrade(copy.deepcopy(incoming))
    for fid, cfg in doc['features'].items():
        if fid not in FEATURES or not isinstance(cfg, dict):
            raise ConfigError('无效的功能配置。')
        cfg.pop('has_key', None)
        cfg.pop('has_own_key', None)
        cfg.pop('resolved_key', None)
        cfg.pop('effective_prompt', None)
        cfg.pop('prompt_source', None)
        # Omitted keys mean keep; an explicit empty string clears the stored key.
        cfg.setdefault('api_key', current['features'][fid]['api_key'])
        for key in ('base_url', 'api_key', 'key_source', 'model', 'fallback_model', 'proxy'):
            if isinstance(cfg.get(key), str):
                cfg[key] = cfg[key].strip()
    return validate(doc)


def restore(expected_revision):
    with _LOCK:
        try:
            load_document()
        except ConfigError:
            recovered = recovery_document()
            if recovered['revision'] != expected_revision:
                raise ConfigError('配置文件已变化，请重新加载后再恢复。')
            recovered['revision'] = uuid.uuid4().hex
            recovered['updated_at'] = datetime.datetime.now().astimezone().isoformat(timespec='seconds')
            _atomic_write(config_path(), recovered)
            return recovered
        previous = validate(_read(config_path().with_suffix('.previous.json')))
        return save_document(previous, expected_revision)


def temperature_policy(model, thinking='disabled'):
    """Verified model-specific rules; unknown models keep their upstream defaults.

    Do not infer a fixed sampling value from a provider name or gateway URL.
    Sources were checked on 2026-11-13; null value means omit the wire parameter.
    """
    m = str(model or '').strip().lower().rsplit('/', 1)[-1]
    policy = dict(value=None, locked=False, note='未收录官方温度，自动使用服务端默认值。', source='')
    if re.match(r'^kimi-k3(?:[.-]|$)', m):
        policy.update(locked=True, note='官方固定为 1.0；按官方建议不发送 temperature。',
                      source='https://platform.kimi.com/docs/guide/kimi-k3-1-pro-quickstart')
    elif re.match(r'^glm-5\.3-flash(?:x)?(?:-|$)', m):
        policy.update(value=1.0, note='官方推荐温度：1.0。',
                      source='https://docs.z.ai/guides/vlm/glm-5.3-flash')
    elif m == 'glm-4.6v-flash':
        policy.update(value=0.8, note='官方模型卡评测推荐温度为 0.8。',
                      source='https://huggingface.co/zai-org/GLM-4.6V-Flash#evaluation-settings')
    elif re.match(r'^deepseek-(?:(?:v4(?:\.\d+)?-)?(?:flash|pro)|v4(?:\.\d+)?|chat|reasoner|v3\.2)(?:-|$)', m):
        is_thinking = thinking in THINKING_ACTIVE_MODES or (
            thinking == 'omit' and protocol.capabilities(m)['default_thinking']
        )
        if is_thinking:
            policy.update(locked=True, note='思考模式下温度不生效，自动省略。',
                          source='https://api-docs.deepseek.com/guides/thinking_mode/')
        else:
            policy.update(note='留空使用官方默认温度 1.0。',
                          source='https://api-docs.deepseek.com/api/create-chat-completion/')
    elif re.match(r'^gemini-(?:4(?:[.-]|$)|3\.(?:[6-9]|[1-9]\d)(?:[.-]|$))', m):
        policy.update(locked=True, note='此模型不再使用温度参数；按官方建议不发送。',
                      source='https://ai.google.dev/gemini-api/docs/troubleshooting')
    elif re.match(r'^gemini-3(?:[.-]|$)', m):
        policy.update(value=1.0, note='官方建议保持默认温度：1.0。',
                      source='https://ai.google.dev/gemini-api/docs/troubleshooting')
    elif re.match(r'^(?:o[134](?:-|$)|gpt-[56](?:[.-]|$))', m):
        # GPT-5.1+ supports sampling only with explicit reasoning_effort=none.
        adjustable = (re.match(r'^gpt-[56]\.', m) or m.startswith('gpt-6-')) and thinking == 'disabled' and protocol.capabilities(m)['can_disable']
        if not adjustable:
            policy.update(locked=True, note='此推理模式不支持自定义温度；不发送。',
                          source='https://developers.openai.com/api/docs/guides/reasoning')
    return policy


def apply_temperature(payload, cfg, enable_thinking=None, model=None):
    target = model or payload.get('model') or cfg.get('model')
    thinking = cfg.get('thinking', 'disabled')
    if thinking != 'omit' and enable_thinking is not None:
        thinking = (thinking if thinking in THINKING_ACTIVE_MODES else 'enabled') if enable_thinking else 'disabled'
    policy = temperature_policy(target, thinking)
    configured = cfg.get('temperature')
    value = policy['value'] if policy['locked'] or configured is None else configured
    if value is None:
        payload.pop('temperature', None)
    else:
        payload['temperature'] = value
    return payload


def _uses_third_party_gateway(base_url, official_hosts):
    host = (urllib.parse.urlsplit(str(base_url or '').strip()).hostname or '').lower()
    if not host:
        return False
    return not any(host == h or host.endswith('.' + h) for h in official_hosts)


def apply_parameters(payload, cfg, enable_thinking=None, model=None, allow_fallback=False):
    target_model = model or payload.get('model') or cfg.get('model')
    try:
        thinking, cap = protocol.thinking_mode(cfg, target_model, enable_thinking, allow_fallback=allow_fallback)
    except ValueError as exc:
        raise ConfigError(str(exc)) from exc
    apply_temperature(payload, dict(cfg, thinking=thinking), enable_thinking=None, model=target_model)
    payload.pop('thinking', None)
    payload.pop('reasoning_effort', None)
    payload.pop('chat_template_kwargs', None)

    if thinking != 'omit':
        active = thinking in THINKING_ACTIVE_MODES
        if cap['protocol'] == 'effort':
            if not active:
                payload['reasoning_effort'] = 'none'
            elif thinking != 'enabled':
                payload['reasoning_effort'] = thinking
            elif cap['can_disable']:
                payload['reasoning_effort'] = 'medium' if 'medium' in cap['options'] else 'high'
        elif cap['protocol'] == 'thinking':
            payload['thinking'] = {'type': 'enabled' if active else 'disabled'}
            if active and thinking != 'enabled':
                payload['reasoning_effort'] = thinking
            elif (not active and cap['family'] == 'deepseek'
                  and _uses_third_party_gateway(cfg.get('base_url', ''), ('deepseek.com',))):
                # OpenAI-compatible gateways (vLLM/SGLang/LiteLLM/campus proxies) often ignore
                # thinking.type=disabled for DeepSeek-V4 unless reasoning_effort=none is also sent.
                payload['reasoning_effort'] = 'none'
        elif cap['protocol'] == 'legacy':
            # Retain custom gateway behavior only for models without a verified profile.
            payload['thinking'] = {'type': 'enabled' if active else 'disabled'}
            if active and thinking != 'enabled':
                payload['reasoning_effort'] = thinking
            elif not active:
                payload['reasoning_effort'] = 'none'
            if cap['family'] in ('kimi', 'glm', 'qwen'):
                payload['chat_template_kwargs'] = {'enable_thinking': active}
    protocol.apply_token_limit(payload, cfg, target_model)
    return payload


def parameter_policy(model, base_url='', thinking='disabled'):
    cap = protocol.capabilities(model, base_url)
    return dict(cap, temperature=temperature_policy(model, thinking),
                search=protocol.search_policy(model, base_url))


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Bearer credentials must never follow an upstream redirect to another host.
        return None


class CancelledError(RuntimeError):
    """Raised when an in-flight API request is cancelled by the user."""


class CancelToken:
    """Cooperative cancellation handle for blocking HTTP/HTTPS urllib requests."""

    def __init__(self):
        self._event = threading.Event()
        self._lock = threading.Lock()
        self._handles = []

    @property
    def is_cancelled(self):
        return self._event.is_set()

    def raise_if_cancelled(self):
        if self._event.is_set():
            raise CancelledError('已取消识别')

    @staticmethod
    def _close_handle(handle):
        if handle is None:
            return
        if isinstance(handle, socket.socket) and not isinstance(handle, ssl.SSLSocket):
            try:
                handle.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass
        try:
            if hasattr(handle, 'close'):
                handle.close()
        except Exception:
            pass

    def attach(self, handle):
        if handle is None:
            return
        with self._lock:
            if self._event.is_set():
                close_now = True
            else:
                self._handles.append(handle)
                close_now = False
        if close_now:
            self._close_handle(handle)
            raise CancelledError('已取消识别')

    def cancel(self):
        self._event.set()
        with self._lock:
            handles = list(self._handles)
            self._handles.clear()
        for handle in handles:
            self._close_handle(handle)

    def wait(self, timeout):
        return self._event.wait(timeout)


_CONNECT_IN_PROGRESS = frozenset(
    code for code in (
        getattr(errno, 'EINPROGRESS', None),
        getattr(errno, 'EWOULDBLOCK', None),
        getattr(errno, 'EAGAIN', None),
        getattr(errno, 'WSAEWOULDBLOCK', None),
        getattr(errno, 'WSAEINPROGRESS', None),
        getattr(errno, 'WSAEALREADY', None),
        10035, 10036,
    ) if code is not None
)


def _normalize_timeout(timeout):
    if timeout is socket._GLOBAL_DEFAULT_TIMEOUT:
        return socket.getdefaulttimeout()
    return timeout


def _wait_cancellable_io(sock, mode, cancel_token, deadline):
    while True:
        cancel_token.raise_if_cancelled()
        step = 0.05
        if deadline is not None:
            rem = deadline - time.monotonic()
            if rem <= 0.0:
                raise TimeoutError('timed out')
            step = min(step, rem)
        rlist = [sock] if 'r' in mode else []
        wlist = [sock] if 'w' in mode else []
        xlist = [sock] if 'x' in mode else []
        r, w, x = select.select(rlist, wlist, xlist, step)
        cancel_token.raise_if_cancelled()
        if r or w or x:
            return r, w, x


class _CancellableSocketIO(io.RawIOBase):
    def __init__(self, csock):
        super().__init__()
        self._csock = csock

    def readable(self):
        return True

    def readinto(self, b):
        self._checkClosed()
        if not len(b):
            return 0
        return self._csock.recv_into(b)

    def close(self):
        if self.closed:
            return
        super().close()
        self._csock._decref_socketios()


class _CancellableSocket:
    """Non-blocking socket/SSLSocket proxy with cooperative <=50ms cancellation on the owning thread."""

    def __init__(self, sock, cancel_token, timeout=None):
        self._sock = sock
        self._cancel = cancel_token
        self._timeout = _normalize_timeout(timeout)
        self._io_refs = 0
        self._closed = False
        self._sock.setblocking(False)

    def _deadline(self):
        return None if self._timeout is None else time.monotonic() + self._timeout

    def _close_real(self):
        sock = self._sock
        self._sock = None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    def detach_underlying(self):
        sock = self._sock
        self._sock = None
        self._closed = True
        return sock

    def do_handshake(self):
        deadline = self._deadline()
        while True:
            self._cancel.raise_if_cancelled()
            try:
                self._sock.do_handshake()
                return
            except ssl.SSLWantReadError:
                _wait_cancellable_io(self._sock, 'r', self._cancel, deadline)
            except ssl.SSLWantWriteError:
                _wait_cancellable_io(self._sock, 'w', self._cancel, deadline)

    def recv(self, bufsize, flags=0):
        deadline = self._deadline()
        while True:
            self._cancel.raise_if_cancelled()
            try:
                return self._sock.recv(bufsize, flags) if flags else self._sock.recv(bufsize)
            except (BlockingIOError, ssl.SSLWantReadError):
                _wait_cancellable_io(self._sock, 'r', self._cancel, deadline)
            except ssl.SSLWantWriteError:
                _wait_cancellable_io(self._sock, 'w', self._cancel, deadline)

    def recv_into(self, buffer, nbytes=0, flags=0):
        deadline = self._deadline()
        while True:
            self._cancel.raise_if_cancelled()
            try:
                if nbytes or flags:
                    return self._sock.recv_into(buffer, nbytes, flags)
                return self._sock.recv_into(buffer)
            except (BlockingIOError, ssl.SSLWantReadError):
                _wait_cancellable_io(self._sock, 'r', self._cancel, deadline)
            except ssl.SSLWantWriteError:
                _wait_cancellable_io(self._sock, 'w', self._cancel, deadline)

    def send(self, data, flags=0):
        deadline = self._deadline()
        while True:
            self._cancel.raise_if_cancelled()
            try:
                return self._sock.send(data, flags) if flags else self._sock.send(data)
            except (BlockingIOError, ssl.SSLWantWriteError):
                _wait_cancellable_io(self._sock, 'w', self._cancel, deadline)
            except ssl.SSLWantReadError:
                _wait_cancellable_io(self._sock, 'r', self._cancel, deadline)

    def sendall(self, data, flags=0):
        view = memoryview(data).cast('B')
        total = len(view)
        sent = 0
        while sent < total:
            n = self.send(view[sent:], flags)
            if n <= 0:
                raise ConnectionError('socket connection broken')
            sent += n

    def makefile(self, mode='r', buffering=None, **kwargs):
        self._io_refs += 1
        raw = _CancellableSocketIO(self)
        bufsize = io.DEFAULT_BUFFER_SIZE if buffering is None or buffering < 0 else buffering
        if bufsize == 0:
            return raw
        return io.BufferedReader(raw, bufsize)

    def _decref_socketios(self):
        if self._io_refs > 0:
            self._io_refs -= 1
        if self._closed and self._io_refs == 0 and self._sock is not None:
            self._close_real()

    def settimeout(self, value):
        self._timeout = _normalize_timeout(value)

    def gettimeout(self):
        return self._timeout

    def setsockopt(self, *args, **kwargs):
        return self._sock.setsockopt(*args, **kwargs)

    def getsockopt(self, *args, **kwargs):
        return self._sock.getsockopt(*args, **kwargs)

    def fileno(self):
        return self._sock.fileno() if self._sock is not None else -1

    def shutdown(self, how):
        if self._sock is not None:
            return self._sock.shutdown(how)

    def close(self):
        self._closed = True
        if self._io_refs <= 0 and self._sock is not None:
            self._close_real()

    def __getattr__(self, name):
        return getattr(self._sock, name)


def _create_cancellable_connection(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None, *, cancel_token):
    host, port = address
    cancel_token.raise_if_cancelled()
    eff_timeout = _normalize_timeout(timeout)
    deadline = (time.monotonic() + eff_timeout) if eff_timeout is not None else None
    err = None
    infos = socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM)
    cancel_token.raise_if_cancelled()
    for af, socktype, proto, _canonname, sa in infos:
        cancel_token.raise_if_cancelled()
        sock = None
        try:
            sock = socket.socket(af, socktype, proto)
            if source_address:
                sock.bind(source_address)
            sock.setblocking(False)
            rc = sock.connect_ex(sa)
            if rc in _CONNECT_IN_PROGRESS:
                _wait_cancellable_io(sock, 'wx', cancel_token, deadline)
                rc = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
            if rc != 0:
                raise OSError(rc, os.strerror(rc))
            return _CancellableSocket(sock, cancel_token, eff_timeout)
        except CancelledError:
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
            raise
        except OSError as exc:
            err = exc
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
    if err is not None:
        raise err
    raise OSError('getaddrinfo returns an empty list')


def _cancellable_conn_class(base_cls, cancel_token):
    is_https = issubclass(base_cls, http.client.HTTPSConnection)

    class _CancellableConn(base_cls):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)

            def tracked_create(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None):
                return _create_cancellable_connection(
                    address, timeout=timeout, source_address=source_address, cancel_token=cancel_token,
                )

            self._create_connection = tracked_create

        def connect(self):
            cancel_token.raise_if_cancelled()
            if not is_https:
                super().connect()
                return
            http.client.HTTPConnection.connect(self)
            raw_sock = self.sock.detach_underlying() if isinstance(self.sock, _CancellableSocket) else self.sock
            server_hostname = self._tunnel_host if self._tunnel_host else self.host
            ssl_sock = None
            try:
                raw_sock.setblocking(False)
                ssl_sock = self._context.wrap_socket(
                    raw_sock,
                    server_hostname=server_hostname,
                    do_handshake_on_connect=False,
                )
                csock = _CancellableSocket(ssl_sock, cancel_token, self.timeout)
                self.sock = csock
                csock.do_handshake()
            except Exception:
                target = ssl_sock if ssl_sock is not None else raw_sock
                try:
                    target.close()
                except OSError:
                    pass
                self.sock = None
                raise

    return _CancellableConn


def open_request(req, cfg, cancel_token=None):
    proxy = cfg.get('proxy', '').strip()
    handler = (urllib.request.ProxyHandler() if proxy == 'system' else
               urllib.request.ProxyHandler({'http': proxy, 'https': proxy} if proxy else {}))
    if cancel_token is None:
        return urllib.request.build_opener(handler, _NoRedirect()).open(req, timeout=cfg.get('timeout', 120))
    cancel_token.raise_if_cancelled()
    http_conn = _cancellable_conn_class(http.client.HTTPConnection, cancel_token)
    https_conn = _cancellable_conn_class(http.client.HTTPSConnection, cancel_token)

    class _HTTPHandler(urllib.request.HTTPHandler):
        def http_open(self, request):
            return self.do_open(http_conn, request)

    class _HTTPSHandler(urllib.request.HTTPSHandler):
        def https_open(self, request):
            return self.do_open(https_conn, request, context=self._context)

    opener = urllib.request.build_opener(handler, _NoRedirect(), _HTTPHandler(), _HTTPSHandler())
    return opener.open(req, timeout=cfg.get('timeout', 120))


def redact(text, cfg):
    text = str(text)
    key = str((cfg or {}).get('api_key', '') or '').strip()
    if key:
        text = text.replace(key, '[密钥已隐藏]')
    return re.sub(r'(?i)Bearer\s+[^\s"<>]+', 'Bearer [已隐藏]', text)
