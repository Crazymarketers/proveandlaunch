"""Converts a design template (docs/screens/**/source/*.dc.html body) into JSX, keeping every class,
style and copy unchanged. Template holes {{x}} become {x}; <sc-if>/<sc-for> become && / .map().
The output is a starting point: data bindings are then wired by hand in the screen component."""
import re, sys
from html.parser import HTMLParser

VOID = {"input", "img", "br", "hr", "meta", "link", "path", "circle", "rect", "polyline", "line"}
ATTR = {"class": "className", "for": "htmlFor", "autocomplete": "autoComplete", "spellcheck": "spellCheck",
        "maxlength": "maxLength", "inputmode": "inputMode", "tabindex": "tabIndex", "readonly": "readOnly",
        "colspan": "colSpan", "rowspan": "rowSpan", "stroke-width": "strokeWidth", "stroke-linecap": "strokeLinecap",
        "stroke-linejoin": "strokeLinejoin", "viewbox": "viewBox", "onclick": "onClick", "onchange": "onChange",
        "onblur": "onBlur", "oninput": "onInput", "onkeydown": "onKeyDown", "onsubmit": "onSubmit", "enterkeyhint": "enterKeyHint",
        "autofocus": "autoFocus", "datetime": "dateTime", "fill-rule": "fillRule", "clip-rule": "clipRule"}
HOLE = re.compile(r"\{\{\s*(.*?)\s*\}\}")

def camel(p): return re.sub(r"-([a-z])", lambda m: m.group(1).upper(), p.strip())

def style_obj(s):
    """Turns an inline style string into a JSX style object."""
    parts = []
    for decl in [d for d in s.split(";") if d.strip()]:
        k, _, v = decl.partition(":")
        k, v = camel(k), v.strip()
        if HOLE.search(v):
            v = "`" + HOLE.sub(lambda m: "${" + m.group(1) + "}", v) + "`"
        elif re.fullmatch(r"-?\d+(\.\d+)?", v) and k not in ("fontWeight", "lineHeight", "opacity", "zIndex", "flex", "order"):
            v = v  # bare number
        else:
            v = repr(v).replace("'", '"') if '"' not in v else repr(v)
        parts.append(f"{k}: {v}")
    return "{{ " + ", ".join(parts) + " }}"

def attr_val(name, v):
    """Turns one HTML attribute value into its JSX form."""
    if v is None: return ""
    if name == "style": return "=" + style_obj(v)
    m = HOLE.fullmatch(v.strip())
    if m: return "={" + m.group(1) + "}"
    if HOLE.search(v): return "={`" + HOLE.sub(lambda m: "${" + m.group(1) + "}", v) + "`}"
    if name.lower() in ("maxlength", "tabindex", "colspan", "rowspan") and re.fullmatch(r"-?\d+", v): return "={" + v + "}"
    if name.lower() in ("spellcheck",) and v in ("true", "false"): return "={" + v + "}"
    return '="' + v.replace('"', "&quot;") + '"'

class P(HTMLParser):
    """HTML parser that writes the design templates out as JSX."""
    def __init__(self):
        super().__init__(convert_charrefs=False); self.out = []; self.stack = []
    def emit(self, s): self.out.append(s)
    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "sc-if":
            self.stack.append("if"); self.emit("{(" + HOLE.fullmatch(a["value"].strip()).group(1) + ") && (<>"); return
        if tag == "sc-for":
            self.stack.append("for")
            lst = HOLE.fullmatch(a["list"].strip()).group(1); x = a.get("as", "x")
            self.emit("{(" + lst + ").map((" + x + ", " + x + "_i) => (<Fragment key={" + x + "_i}>"); return
        self.stack.append(tag)
        s = "<" + tag
        for k, v in attrs:
            if k.startswith("hint-"): continue
            n = ATTR.get(k.lower(), k)
            s += " " + n + attr_val(k, v)
        s += " />" if tag in VOID else ">"
        if tag in VOID: self.stack.pop()
        self.emit(s)
    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID: self.handle_endtag(tag)
    def handle_endtag(self, tag):
        if tag in VOID: return
        t = self.stack.pop() if self.stack else tag
        if t == "if": self.emit("</>)}"); return
        if t == "for": self.emit("</Fragment>))}"); return
        self.emit("</" + tag + ">")
    def handle_data(self, d):
        d = d.replace("{", "&#123;").replace("}", "&#125;")
        d = re.sub(r"&#123;&#123;\s*(.*?)\s*&#125;&#125;", lambda m: "{" + m.group(1) + "}", d)
        self.emit(d)
    def handle_entityref(self, n): self.emit(f"&{n};")
    def handle_charref(self, n): self.emit(f"&#{n};")

p = P(); p.feed(open(sys.argv[1]).read()); print("".join(p.out))
