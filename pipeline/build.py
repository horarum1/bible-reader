"""Build the reader's data files from the downloaded sources.

Usage:  python -P pipeline/build.py [--books RUT,1JN] [--src sources] [--out app/data]

Outputs (all keyed by Strong's / extended Strong's):
  app/data/books/<ID>.json   one file per book (words, glosses, parsing, BSB/KJV)
  app/data/lemmas.json       lemma table: form, short gloss, frequency, lexicon ids
  app/data/lex/bdb.json      Brown-Driver-Briggs entries (HTML snippets)
  app/data/lex/thayer.json   Thayer's entries
  app/data/lex/abbott.json   Abbott-Smith entries
  app/data/index.json        book list + file list for the service worker
"""
import argparse, csv, html, json, os, re, sys, zipfile
from collections import Counter, defaultdict
import xml.etree.ElementTree as ET

sys.stdout.reconfigure(encoding='utf-8')
csv.field_size_limit(10**8)

# ---------------------------------------------------------------- books
# id, Macula code, English name, BSB/TVTMS name, OSHB file, SBLGNT file, KJV USFM code
BOOKS = [
    ('GEN', 'Genesis', 'Gen'), ('EXO', 'Exodus', 'Exod'), ('LEV', 'Leviticus', 'Lev'),
    ('NUM', 'Numbers', 'Num'), ('DEU', 'Deuteronomy', 'Deut'), ('JOS', 'Joshua', 'Josh'),
    ('JDG', 'Judges', 'Judg'), ('RUT', 'Ruth', 'Ruth'), ('1SA', '1 Samuel', '1Sam'),
    ('2SA', '2 Samuel', '2Sam'), ('1KI', '1 Kings', '1Kgs'), ('2KI', '2 Kings', '2Kgs'),
    ('1CH', '1 Chronicles', '1Chr'), ('2CH', '2 Chronicles', '2Chr'), ('EZR', 'Ezra', 'Ezra'),
    ('NEH', 'Nehemiah', 'Neh'), ('EST', 'Esther', 'Esth'), ('JOB', 'Job', 'Job'),
    ('PSA', 'Psalms', 'Ps'), ('PRO', 'Proverbs', 'Prov'), ('ECC', 'Ecclesiastes', 'Eccl'),
    ('SNG', 'Song of Solomon', 'Song'), ('ISA', 'Isaiah', 'Isa'), ('JER', 'Jeremiah', 'Jer'),
    ('LAM', 'Lamentations', 'Lam'), ('EZK', 'Ezekiel', 'Ezek'), ('DAN', 'Daniel', 'Dan'),
    ('HOS', 'Hosea', 'Hos'), ('JOL', 'Joel', 'Joel'), ('AMO', 'Amos', 'Amos'),
    ('OBA', 'Obadiah', 'Obad'), ('JON', 'Jonah', 'Jonah'), ('MIC', 'Micah', 'Mic'),
    ('NAM', 'Nahum', 'Nah'), ('HAB', 'Habakkuk', 'Hab'), ('ZEP', 'Zephaniah', 'Zeph'),
    ('HAG', 'Haggai', 'Hag'), ('ZEC', 'Zechariah', 'Zech'), ('MAL', 'Malachi', 'Mal'),
    ('MAT', 'Matthew', 'Matt'), ('MRK', 'Mark', 'Mark'), ('LUK', 'Luke', 'Luke'),
    ('JHN', 'John', 'John'), ('ACT', 'Acts', 'Acts'), ('ROM', 'Romans', 'Rom'),
    ('1CO', '1 Corinthians', '1Cor'), ('2CO', '2 Corinthians', '2Cor'), ('GAL', 'Galatians', 'Gal'),
    ('EPH', 'Ephesians', 'Eph'), ('PHP', 'Philippians', 'Phil'), ('COL', 'Colossians', 'Col'),
    ('1TH', '1 Thessalonians', '1Thess'), ('2TH', '2 Thessalonians', '2Thess'),
    ('1TI', '1 Timothy', '1Tim'), ('2TI', '2 Timothy', '2Tim'), ('TIT', 'Titus', 'Titus'),
    ('PHM', 'Philemon', 'Phlm'), ('HEB', 'Hebrews', 'Heb'), ('JAS', 'James', 'Jas'),
    ('1PE', '1 Peter', '1Pet'), ('2PE', '2 Peter', '2Pet'), ('1JN', '1 John', '1John'),
    ('2JN', '2 John', '2John'), ('3JN', '3 John', '3John'), ('JUD', 'Jude', 'Jude'),
    ('REV', 'Revelation', 'Rev'),
]
BOOK = {b[0]: {'id': b[0], 'name': b[1], 'osis': b[2], 'ot': i < 39} for i, b in enumerate(BOOKS)}
BSB_NAME = {b[0]: b[1] for b in BOOKS}
BSB_NAME['SNG'] = 'Song of Solomon'
BSB_NAME['PSA'] = 'Psalm'   # bsb.txt and bsb_tables use the singular


def strip_zeros(s):
    m = re.match(r'0*(\d+)\s*([a-z]?)', s or '')
    return (m.group(1) + m.group(2)) if m else ''


def strong_num(s):
    m = re.match(r'[HG]?0*(\d+)', s or '')
    return m.group(1) if m else ''


def heb_key(lang, strong):
    return ('A' if lang == 'A' else 'H') + strip_zeros(strong)


def clean_gloss(g):
    return (g or '').replace('.', ' ').strip()


# ---------------------------------------------------------------- parsing labels
HEB_PGN = {'first': '1', 'second': '2', 'third': '3'}
HEB_G = {'masculine': 'm', 'feminine': 'f', 'common': 'c', 'both': 'c'}
HEB_N = {'singular': 's', 'plural': 'p', 'dual': 'd'}
HEB_ST = {'construct': 'cstr', 'absolute': '', 'determined': 'det'}
HEB_TYPE = {'qatal': 'perf', 'yiqtol': 'impf', 'wayyiqtol': 'wayyiqtol', 'weqatal': 'weqatal',
            'imperative': 'impv', 'jussive': 'juss', 'cohortative': 'coh',
            'participle active': 'ptc', 'participle passive': 'ptc pass', 'participle': 'ptc',
            'infinitive construct': 'inf cstr', 'infinitive absolute': 'inf abs'}
POS_ABBR = {'noun': 'n', 'adjective': 'adj', 'pronoun': 'pron', 'preposition': 'prep',
            'conjunction': 'conj', 'adverb': 'adv', 'particle': 'part', 'suffix': 'sfx',
            'interjection': 'interj', 'verb': 'v'}


def heb_parse(d):
    pos = d['pos']
    pgn = HEB_PGN.get(d['person'], '') + HEB_G.get(d['gender'], '') + HEB_N.get(d['number'], '')
    m = d['morph']
    if pos == 'verb':
        stem = d['stem'].capitalize() if d['stem'] else ''
        ty = HEB_TYPE.get(d['type'], d['type'])
        return ' '.join(x for x in (stem, ty, pgn) if x)
    if pos == 'suffix':
        return 'sfx ' + pgn
    if m.startswith('Td'):
        return 'art'
    if m.startswith('To'):
        return 'DDO'
    if pos == 'noun' and m.startswith('Np'):
        return 'pn'
    if m.startswith('Ng') or m.startswith('Ag'):
        return ' '.join(x for x in ('gent', HEB_G.get(d['gender'], '') + HEB_N.get(d['number'], '')) if x)
    gn = HEB_G.get(d['gender'], '') + HEB_N.get(d['number'], '')
    st = HEB_ST.get(d['state'], '')
    return ' '.join(x for x in (POS_ABBR.get(pos, pos), gn, st) if x)


GRK_T = {'present': 'pres', 'imperfect': 'impf', 'future': 'fut', 'aorist': 'aor',
         'perfect': 'pf', 'pluperfect': 'plpf'}
GRK_V = {'active': 'act', 'middle': 'mid', 'passive': 'pass', 'middlepassive': 'mid/pass'}
GRK_M = {'indicative': 'ind', 'subjunctive': 'subj', 'optative': 'opt', 'imperative': 'impv',
         'infinitive': 'inf', 'participle': 'ptc'}
GRK_C = {'nominative': 'nom', 'genitive': 'gen', 'dative': 'dat', 'accusative': 'acc', 'vocative': 'voc'}
GRK_N = {'singular': 'sg', 'plural': 'pl'}
GRK_G = {'masculine': 'm', 'feminine': 'f', 'neuter': 'n'}
GRK_P = {'first': '1', 'second': '2', 'third': '3'}


def grk_parse(d):
    if d['class'] == 'verb':
        parts = [GRK_T.get(d['tense'], d['tense']), GRK_V.get(d['voice'], d['voice']),
                 GRK_M.get(d['mood'], d['mood'])]
        if d['mood'] == 'participle':
            parts += [GRK_C.get(d['case'], ''), GRK_N.get(d['number'], ''), GRK_G.get(d['gender'], '')]
        elif d['person']:
            parts += [GRK_P.get(d['person'], '') + GRK_N.get(d['number'], '')]
        return ' '.join(p for p in parts if p)
    if d['class'] == 'noun' and d['type'] == 'proper':
        return ' '.join(p for p in ('pn', GRK_C.get(d['case'], ''), GRK_N.get(d['number'], ''),
                                    GRK_G.get(d['gender'], '')) if p)
    cls = {'noun': 'n', 'adj': 'adj', 'det': 'art', 'pron': 'pron', 'prep': 'prep', 'conj': 'conj',
           'adv': 'adv', 'ptcl': 'part', 'intj': 'interj', 'num': 'num'}.get(d['class'], d['class'])
    parts = [cls]
    if d['person']:
        parts.append(GRK_P.get(d['person'], '') + GRK_N.get(d['number'], ''))
    if d['case']:
        parts += [GRK_C.get(d['case'], ''), GRK_N.get(d['number'], ''), GRK_G.get(d['gender'], '')]
    return ' '.join(p for p in parts if p)


# ---------------------------------------------------------------- Macula readers
def read_tsv(path):
    with open(path, encoding='utf-8', newline='') as fh:
        hdr = next(fh).rstrip('\n').split('\t')
        for line in fh:
            c = line.rstrip('\n').split('\t')
            c += [''] * (len(hdr) - len(c))
            yield dict(zip(hdr, c))


REF_RE = re.compile(r'(\w+) (\d+):(\d+)!(\d+)')

PROCLITIC = {'conjunction', 'preposition'}


def head_index(morphs):
    """Index of the content morpheme in a Hebrew word (skip proclitics and suffixes)."""
    idx = list(range(len(morphs)))
    while len(idx) > 1 and (morphs[idx[0]]['pos'] in PROCLITIC or morphs[idx[0]]['morph'].startswith('Td')):
        idx.pop(0)
    while len(idx) > 1 and morphs[idx[-1]]['pos'] == 'suffix':
        idx.pop()
    return idx[0]


def load_hebrew(src, wanted):
    """Return (freq Counter by key, lemma info, words by book -> [(c,v,word)])."""
    freq = Counter()
    gloss_votes = defaultdict(Counter)
    lemma_form = {}
    books = defaultdict(list)
    cur = None  # (book, c, v, n)
    group = []

    def flush():
        if cur and cur[0] in wanted:
            books[cur[0]].append((cur[1], cur[2], group[:]))

    for d in read_tsv(os.path.join(src, 'macula-hebrew.tsv')):
        m = REF_RE.match(d['ref'])
        if not m:
            continue
        b, c, v, n = m.group(1), int(m.group(2)), int(m.group(3)), int(m.group(4))
        key = heb_key(d['lang'], d['strongnumberx'])
        if key[1:]:
            freq[key] += 1
            gloss_votes[key][clean_gloss(d['english'] or d['gloss'])] += 1
            lemma_form.setdefault(key, d['lemma'])
        if (b, c, v, n) != cur:
            flush()
            cur = (b, c, v, n)
            group = []
        if b in wanted:
            d['key'] = key
            group.append(d)
    flush()
    return freq, gloss_votes, lemma_form, books


def nfc(s):
    import unicodedata
    return unicodedata.normalize('NFC', s or '').strip()


def load_greek(src, wanted, headwords):
    """Macula Greek's 'strong' column is form-based (ἦν = G2258, ἡμῶν = G2257).
    Re-key every word by its lemma: the Strong's number whose lexicon headword is
    that lemma (εἰμί = G1510, ἐγώ = G1473); fall back to the lemma's commonest number."""
    rows = list(read_tsv(os.path.join(src, 'macula-greek-SBLGNT.tsv')))
    votes = defaultdict(Counter)
    for d in rows:
        votes[nfc(d['lemma'])][strong_num(d['strong'])] += 1
    lemma_key = {}
    for lem, cnt in votes.items():
        g = headwords.get(lem)
        if not g:
            g = 'G' + cnt.most_common(1)[0][0]
        lemma_key[lem] = g
    freq = Counter()
    gloss_votes = defaultdict(Counter)
    lemma_form = {}
    books = defaultdict(list)
    for d in rows:
        m = REF_RE.match(d['ref'])
        if not m:
            continue
        b, c, v = m.group(1), int(m.group(2)), int(m.group(3))
        key = lemma_key.get(nfc(d['lemma']), 'G' + strong_num(d['strong']))
        if key != 'G':
            freq[key] += 1
            gloss_votes[key][(d['english'] or '').strip()] += 1
            lemma_form.setdefault(key, d['lemma'])
        if b in wanted:
            d['key'] = key
            books[b].append((c, v, [d]))
    return freq, gloss_votes, lemma_form, books


# ---------------------------------------------------------------- BSB tables
def ensure_bsb_tsv(src):
    tsv = os.path.join(src, 'bsb_tables.tsv')
    if os.path.exists(tsv):
        return tsv
    import openpyxl  # only needed once
    wb = openpyxl.load_workbook(os.path.join(src, 'bsb_tables.xlsx'), read_only=True)
    ws = wb['biblosinterlinear96']
    with open(tsv, 'w', encoding='utf-8', newline='') as out:
        for row in ws.iter_rows(values_only=True):
            out.write('\t'.join('' if v is None else str(v).replace('\t', ' ').replace('\n', ' ')
                                for v in row) + '\n')
    return tsv


VERSEID_RE = re.compile(r'^(.+) (\d+):(\d+)$')
BSB_PARS = set()  # {(bookname, c, v)} English verses where a BSB paragraph starts


def load_bsb_tables(src, wanted_names):
    """{(bookname, c, v): [row dicts]} for wanted books."""
    out = defaultdict(list)
    cur = None
    with open(ensure_bsb_tsv(src), encoding='utf-8') as fh:
        next(fh)
        for line in fh:
            c = line.rstrip('\n').split('\t')
            if len(c) < 19:
                continue
            if c[12]:
                m = VERSEID_RE.match(c[12])
                cur = (m.group(1), int(m.group(2)), int(m.group(3))) if m else None
            if cur and cur[0] in wanted_names and c[15].strip():
                BSB_PARS.add(cur)  # BSB paragraph begins in this English verse
            if not cur or cur[0] not in wanted_names or not c[5]:
                continue
            out[cur].append({
                'hsort': float(c[0] or 0), 'gsort': float(c[1] or 0), 'text': c[5],
                'strong': c[10] or c[11], 'bsb': c[18].strip(), 'parse': c[8],
                'eng': (cur[1], cur[2]),
            })
    return out


def bsb_word(s):
    s = s.strip()
    if s in ('-', '. . .', 'vvv', ''):
        return ''
    return re.sub(r'\s+', ' ', s)


# ---------------------------------------------------------------- English texts
def load_bsb_text(src):
    out = {}
    with open(os.path.join(src, 'bsb.txt'), encoding='utf-8-sig') as fh:
        for line in fh:
            if '\t' not in line:
                continue
            ref, txt = line.rstrip('\n').split('\t', 1)
            m = VERSEID_RE.match(ref)
            if m:
                out[(m.group(1), int(m.group(2)), int(m.group(3)))] = txt.strip()
    return out


def load_kjv(src, wanted):
    """{book: {(c,v): (html_text, [(word, strongkey)])}}"""
    z = zipfile.ZipFile(os.path.join(src, 'eng-kjv2006_usfm.zip'))
    out = {}
    for n in z.namelist():
        code = n[3:6]
        if code not in wanted:
            continue
        t = z.read(n).decode('utf-8-sig')
        t = re.sub(r'\\f .*?\\f\*', '', t, flags=re.S)
        t = re.sub(r'\\x .*?\\x\*', '', t, flags=re.S)
        verses = {}
        c = 0
        for tok in re.split(r'(\\c \d+|\\v \d+)', t):
            if tok.startswith('\\c '):
                c = int(tok[3:]); continue
            if tok.startswith('\\v '):
                v = int(tok[3:]); verses[(c, v)] = ''; continue
            if c and verses:
                last = list(verses)[-1]
                verses[last] += tok
        res = {}
        for cv, raw in verses.items():
            words = []
            def wrep(m):
                w, attrs = m.group(1), m.group(2)
                sm = re.search(r'strong="([^"]+)"', attrs)
                if sm:
                    for s in sm.group(1).split():
                        lang = s[0]
                        words.append((re.sub(r'[^\w’\'-]', '', w), lang + strong_num(s)))
                return w
            txt = re.sub(r'\\\+?w ([^|\\]*)\|([^\\]*)\\\+?w\*', wrep, raw)
            txt = re.sub(r'\\\+?add (.*?)\\\+?add\*', r'<i>\1</i>', txt)
            txt = re.sub(r'\\\+?nd (.*?)\\\+?nd\*', r'\1', txt)
            txt = re.sub(r'\\\+?wj (.*?)\\\+?wj\*', r'\1', txt)
            txt = re.sub(r'\\[a-z]+\d?\*?', ' ', txt)
            txt = txt.replace('¶', '')
            txt = re.sub(r'\s+', ' ', txt).strip()
            res[cv] = (txt, words)
        out[code] = res
    return out


# ---------------------------------------------------------------- paragraphs
def heb_paragraph_marks(src, osis):
    """{(c,v): 'P'|'S'} from OSHB (petuchah / setumah after the verse)."""
    path = os.path.join(src, f'{osis}.xml')
    if not os.path.exists(path):
        return {}
    t = open(path, encoding='utf-8').read()
    out = {}
    for m in re.finditer(r'<verse osisID="[^.]+\.(\d+)\.(\d+)">(.*?)</verse>', t, re.S):
        body = m.group(3)
        if 'x-pe' in body:
            out[(int(m.group(1)), int(m.group(2)))] = 'P'
        elif 'x-samekh' in body:
            out[(int(m.group(1)), int(m.group(2)))] = 'S'
    return out


def grk_paragraph_starts(src, osis):
    """Indexes (0-based, book word order) of words that begin an SBLGNT paragraph."""
    path = os.path.join(src, f'{osis}.xml')
    if not os.path.exists(path):
        return set(), 0
    root = ET.parse(path).getroot()
    starts, i = set(), 0
    for p in root.iter('p'):
        first = True
        for el in p.iter():
            if el.tag == 'w':
                if first:
                    starts.add(i); first = False
                i += 1
    return starts, i


# ---------------------------------------------------------------- lexicons
def inner_xml(el):
    s = (el.text or '') + ''.join(ET.tostring(ch, encoding='unicode') for ch in el)
    return s


def build_bdb(src):
    ns = '{http://openscriptures.github.com/morphhb/namespace}'
    root = ET.parse(os.path.join(src, 'BrownDriverBriggs.xml')).getroot()
    entries = {}
    for e in root.iter(ns + 'entry'):
        x = ET.tostring(e, encoding='unicode')
        x = x.replace(ns, '').replace('ns0:', '')
        x = re.sub(r'\sxmlns(:\w+)?="[^"]*"', '', x)
        x = re.sub(r'<status[^>]*>.*?</status>', '', x, flags=re.S)
        x = re.sub(r'<entry[^>]*>', '', x, count=1)
        x = x.replace('</entry>', '')
        x = re.sub(r'<w( [^>]*)?>', '<span class="he">', x).replace('</w>', '</span>')
        x = re.sub(r'<def>', '<b>', x).replace('</def>', '</b>')
        x = re.sub(r'<ref r="([^"]+)">', r'<a class="ref" data-r="\1">', x).replace('</ref>', '</a>')
        x = re.sub(r'<sense n="([^"]*)">', r'<div class="sense"><b>\1.</b> ', x).replace('</sense>', '</div>')
        x = re.sub(r'<sense>', '<div class="sense">', x)
        x = re.sub(r'<pos>', '<i>', x).replace('</pos>', '</i>')
        x = re.sub(r'<foreign[^>]*>', '<i>', x).replace('</foreign>', '</i>')
        x = re.sub(r'</?(em|emph)>', '', x)
        x = re.sub(r'</?(?!/?(span|b|i|a|div)\b)[a-zA-Z][^>]*>', '', x)
        entries[e.get('id')] = re.sub(r'\s+', ' ', x).strip()
    li = ET.parse(os.path.join(src, 'LexicalIndex.xml')).getroot()
    strong2bdb = defaultdict(list)
    defs = {}
    for part in li:
        lang = 'A' if part.get('{http://www.w3.org/XML/1998/namespace}lang') == 'arc' else 'H'
        for e in part:
            xr = e.find(ns + 'xref')
            if xr is None or not xr.get('strong'):
                continue
            k = lang + strip_zeros(xr.get('strong'))
            if xr.get('bdb') and xr.get('bdb') not in strong2bdb[k]:
                strong2bdb[k].append(xr.get('bdb'))
            d = e.find(ns + 'def')
            if d is not None and d.text and k not in defs:
                defs[k] = d.text.strip()
    return entries, strong2bdb, defs


def build_thayer(src):
    """Returns ({G#: html}, {headword: G#})."""
    t = open(os.path.join(src, 'thayers.html'), encoding='utf-8').read()
    out, heads = {}, {}
    for m in re.finditer(r'<article class="e"[^>]*>(.*?)</article>', t, re.S):
        body = m.group(1)
        sn = re.search(r'<span class="sn">(G\d+)</span>', body)
        if not sn:
            continue
        hw = re.search(r'<div class="gk">([^<]*)<', body)
        if hw:
            heads.setdefault(nfc(html.unescape(hw.group(1))), sn.group(1))
        body = re.sub(r'<div class="gk">.*?</div>', '', body, count=1, flags=re.S)
        out[sn.group(1)] = body.strip()
    return out, heads


def build_abbott(src):
    t = open(os.path.join(src, 'abbott-smith.tei.xml'), encoding='utf-8').read()
    out, glosses, heads = {}, {}, {}
    for m in re.finditer(r'<entry n="([^"|]*)\|?([^"]*)"[^>]*>(.*?)</entry>', t, re.S):
        strongs = re.findall(r'G\d+', m.group(2))
        if strongs:
            heads.setdefault(nfc(m.group(1)), strongs[0])
        x = m.group(3)
        gl = re.findall(r'<gloss>(.*?)</gloss>', x)
        x = re.sub(r'<note type="occurrencesNT">(\d+)</note>', r'<div class="occ">NT ×\1</div>', x)
        x = re.sub(r'<orth>', '<b class="gk">', x).replace('</orth>', '</b>')
        x = re.sub(r'<ref osisRef="([^"]+)">', r'<a class="ref" data-r="\1">', x)
        x = re.sub(r'<sense n="([^"]*)">', r'<div class="sense"><b>\1</b> ', x)
        x = x.replace('<sense>', '<div class="sense">').replace('</sense>', '</div>')
        x = re.sub(r'<foreign[^>]*>', '<i>', x).replace('</foreign>', '</i>')
        x = re.sub(r'<(emph|gloss)>', '<i>', x)
        x = re.sub(r'</(emph|gloss)>', '</i>', x)
        x = x.replace('</ref>', '</a>').replace('<ref>', '<a>')
        x = re.sub(r'<pb[^>]*/>', '', x)
        x = re.sub(r'</?(?!/?(b|i|a|div)\b)[a-zA-Z][^>]*>', '', x)
        x = re.sub(r'\s+', ' ', x).strip()
        for s in strongs:
            out[s] = (out[s] + '<hr>' + x) if s in out else x
            if gl and s not in glosses:
                glosses[s] = ', '.join(html.unescape(g) for g in gl[:3])
    return out, glosses, heads


# ---------------------------------------------------------------- book assembly
def align_book(words, rows, is_heb):
    """Align every original-language word of a book to a BSB interlinear row.

    Works over the whole book in original-language order (BSB 'Heb Sort' /
    'Greek Sort'), so it is unaffected by Hebrew/Greek vs English verse
    divisions. A word matches a nearby unused row by Strong's number (lemma- or
    form-based) or by its bare letters. Each row carries its English verse, which
    gives the original->English verse mapping used for the parallel text."""
    import difflib
    rows = sorted(rows, key=lambda r: r['hsort'] if is_heb else r['gsort'])
    res = [None] * len(words)

    def wkeys(w):
        if is_heb:
            return bare(''.join(m['text'] for m in w)), {strong_num(m['strongnumberx']) for m in w}
        return bare(w[0]['text']), {strong_num(w[0]['strong']), w[0]['key'][1:]}

    wk = [wkeys(w) for w in words]
    rk = [(bare(r['text']), strong_num(r['strong'])) for r in rows]
    # 1) global diff on the bare (unpointed / unaccented) word forms
    sm = difflib.SequenceMatcher(None, [k[0] for k in wk], [k[0] for k in rk], autojunk=False)
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == 'equal':
            for d in range(i2 - i1):
                res[i1 + d] = rows[j1 + d]
        elif tag == 'replace':
            # 2) inside a differing stretch (spelling, ketiv/qere, text-critical variants):
            #    pair words in order by Strong's number, else by position if lengths agree
            j = j1
            for i in range(i1, i2):
                for k in range(j, j2):
                    if rk[k][1] in wk[i][1]:
                        res[i] = rows[k]; j = k + 1; break
                else:
                    if i2 - i1 == j2 - j1:
                        res[i] = rows[j1 + (i - i1)]
    return res


def bare(s):
    import unicodedata
    s = unicodedata.normalize('NFD', s or '')
    return ''.join(ch for ch in s if ch.isalpha()).lower()


def kjv_for(keys, kjv_words):
    want = set()
    for key in keys:
        if key:
            want.add(('G' if key[0] == 'G' else 'H') + key[1:].rstrip('abcdefg'))
    seen = []
    for w, k in kjv_words:
        if k in want and w and w.lower() not in [s.lower() for s in seen]:
            seen.append(w)
    return ' / '.join(seen)


def build_book(bid, verses_words, is_heb, bsb_rows, bsb_text, kjv, src, lemma_cnt):
    b = BOOK[bid]
    name = BSB_NAME[bid]
    pmarks = heb_paragraph_marks(src, b['osis']) if is_heb else {}
    pstarts, nsbl = (set(), 0) if is_heb else grk_paragraph_starts(src, b['osis'])
    by_verse = defaultdict(list)
    for c, v, w in verses_words:
        by_verse[(c, v)].append(w)
    verses = []
    english = {}
    bsb_par_used = set()
    widx = 0
    stats = Counter()
    order = sorted(by_verse)
    flat = [w for cv in order for w in by_verse[cv]]
    book_rows = [r for (bn, c, v), rs in bsb_rows.items() if bn == name for r in rs]
    aligned_all = iter(align_book(flat, book_rows, is_heb))
    for (c, v) in order:
        words = by_verse[(c, v)]
        aligned = [next(aligned_all) for _ in words]
        # English verse(s) this verse corresponds to, from the word alignment
        eng = []
        for r in aligned:
            if r and r['eng'] not in eng:
                eng.append(r['eng'])
        if not eng:
            eng = [(c, v)]
        eng.sort()
        kjv_words = [x for cv in eng for x in kjv.get(cv, ('', []))[1]]
        out_words = []
        for w, row in zip(words, aligned):
            stats['words'] += 1
            stats['bsb'] += row is not None
            if is_heb:
                hi = head_index(w)
                head = w[hi]
                text = ''.join(m['text'] for m in w)
                after = w[-1]['after']
                # include unwritten morphemes too (e.g. the article assimilated in בָּאָרֶץ)
                gloss = ' '.join(clean_gloss(m['gloss']) for m in w if m['gloss'])
                ow = {'t': text, 'a': after, 'l': head['key'], 'g': gloss, 'p': heb_parse(head)}
                if len(w) > 1:
                    ow['m'] = [[m['text'], m['key'], clean_gloss(m['gloss']), heb_parse(m)] for m in w]
            else:
                d = w[0]
                ow = {'t': d['text'], 'a': d['after'], 'l': d['key'], 'g': d['gloss'], 'p': grk_parse(d)}
                if widx in pstarts and widx:
                    ow['pb'] = 1
                widx += 1
            if row:
                ow['b'] = bsb_word(row['bsb'])
                if row['bsb'].strip() == 'vvv':
                    ow['b'] = '→'
            form_strong = '' if is_heb else 'G' + strong_num(w[0]['strong'])
            k = kjv_for([ow['l'], form_strong], kjv_words)
            if k:
                ow['k'] = k
                stats['kjv'] += 1
            lemma_cnt[ow['l']] += 0
            out_words.append(ow)
        verse = {'c': c, 'v': v, 'w': out_words}
        if (name, *eng[0]) in BSB_PARS and eng[0] not in bsb_par_used:
            verse['bp'] = 1
            bsb_par_used.add(eng[0])
        erefs = [f'{ec}:{ev}' for ec, ev in eng]
        if erefs != [f'{c}:{v}']:
            verse['e'] = erefs
        for (ec, ev), r in zip(eng, erefs):
            english[r] = [bsb_text.get((name, ec, ev), ''), kjv.get((ec, ev), ('', []))[0]]
        if (c, v) in pmarks:
            verse['pm'] = pmarks[(c, v)]
        verses.append(verse)
    if not is_heb and nsbl and nsbl != widx:
        print(f'  ! {bid}: SBLGNT word count {nsbl} != Macula {widx}; paragraph marks may drift')
    print(f"  {bid}: {len(verses)} verses, {stats['words']} words, "
          f"BSB-aligned {stats['bsb']}, KJV-matched {stats['kjv']}")
    return {'id': bid, 'name': b['name'], 'lang': 'he' if is_heb else 'gr',
            'chapters': max(v['c'] for v in verses), 'verses': verses, 'eng': english}


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--books', default='RUT,1JN')
    ap.add_argument('--src', default='sources')
    ap.add_argument('--out', default='app/data')
    a = ap.parse_args()
    wanted = [x.strip().upper() for x in a.books.split(',')] if a.books != 'ALL' else [b[0] for b in BOOKS]
    heb_w = {b for b in wanted if BOOK[b]['ot']}
    grk_w = {b for b in wanted if not BOOK[b]['ot']}
    os.makedirs(os.path.join(a.out, 'books'), exist_ok=True)
    os.makedirs(os.path.join(a.out, 'lex'), exist_ok=True)

    print('Reading Macula Hebrew ...')
    hfreq, hvotes, hform, hbooks = load_hebrew(a.src, heb_w)
    print('Reading lexicons ...')
    bdb, strong2bdb, hdefs = build_bdb(a.src)
    thayer, theads = build_thayer(a.src)
    abbott, aglosses, aheads = build_abbott(a.src)
    print('Reading Macula Greek ...')
    gfreq, gvotes, gform, gbooks = load_greek(a.src, grk_w, {**aheads, **theads})
    print('Reading BSB tables / English texts ...')
    bsb_rows = load_bsb_tables(a.src, {BSB_NAME[b] for b in wanted})
    bsb_text = load_bsb_text(a.src)
    kjv = load_kjv(a.src, set(wanted))

    lemma_cnt = Counter()
    index = {'books': [], 'files': []}
    for bid in [b[0] for b in BOOKS if b[0] in wanted]:
        is_heb = BOOK[bid]['ot']
        words = (hbooks if is_heb else gbooks)[bid]
        if not words:
            print(f'  ! no words for {bid}'); continue
        book = build_book(bid, words, is_heb, bsb_rows, bsb_text, kjv.get(bid, {}), a.src, lemma_cnt)
        fn = f'books/{bid}.json'
        with open(os.path.join(a.out, fn), 'w', encoding='utf-8') as f:
            json.dump(book, f, ensure_ascii=False, separators=(',', ':'))
        index['books'].append({'id': bid, 'name': book['name'], 'lang': book['lang'],
                               'chapters': book['chapters'], 'file': fn})
        index['files'].append(fn)

    # lemma table (whole Bible, so frequencies and glosses are global)
    lemmas = {}
    for freq, votes, form, is_heb in ((hfreq, hvotes, hform, True), (gfreq, gvotes, gform, False)):
        for k, n in freq.items():
            g = hdefs.get(k) if is_heb else aglosses.get(k)
            if not g:
                g = next((x for x, _ in votes[k].most_common() if x), '')
            e = {'w': form.get(k, ''), 'g': g, 'f': n}
            if is_heb:
                ids = strong2bdb.get(k) or strong2bdb.get(k[0] + k[1:].rstrip('abcdefg')) or []
                if ids:
                    e['bdb'] = ids
            lemmas[k] = e
    with open(os.path.join(a.out, 'lemmas.json'), 'w', encoding='utf-8') as f:
        json.dump(lemmas, f, ensure_ascii=False, separators=(',', ':'))
    for name, data in (('bdb', bdb), ('thayer', thayer), ('abbott', abbott)):
        with open(os.path.join(a.out, 'lex', f'{name}.json'), 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, separators=(',', ':'))
        index['files'].append(f'lex/{name}.json')
    index['files'].append('lemmas.json')
    with open(os.path.join(a.out, 'index.json'), 'w', encoding='utf-8') as f:
        json.dump(index, f, ensure_ascii=False, indent=1)
    missing_bdb = [k for k in lemma_cnt if k[0] in 'HA' and 'bdb' not in lemmas.get(k, {})]
    missing_gk = [k for k in lemma_cnt if k[0] == 'G' and k not in thayer and k not in abbott]
    print(f'lemmas: {len(lemmas)}  bdb: {len(bdb)}  thayer: {len(thayer)}  abbott: {len(abbott)}')
    print(f'lemmas in built books without BDB: {len(missing_bdb)} {missing_bdb[:15]}')
    print(f'lemmas in built books without Greek lexicon: {len(missing_gk)} {missing_gk[:15]}')


if __name__ == '__main__':
    main()
