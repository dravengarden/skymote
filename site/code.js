// Colors for the code on this page. Without it the code is plain, but complete.
(() => {
  const string = /"(?:\\.|[^"\\\n])*"/y, number = /\b\d+(?:\.\d+)?\b/y;
  const shell = [
    ["comment", /(?<=^|\s)#[^\n]*/my], ["string", /'[^']*'|"[^"$\n]*"|"\w+=|(?<=\))"/y], ["string", /https?:\/\/[^\s<"']*/y], ["number", /<[^>\n]+>/y],
    ["word", /\$\(|\)(?=")|\||\\$/my], ["key", /(?<=\s)--?[a-zA-Z][\w-]*/y], ["call", /(?<=^(?: {2})*|\$\(|\|\s*)[a-z][\w-]*/my],
  ];
  const rules = {
    js: [["comment", /\/\/[^\n]*/y], ["template", /`(?:\\[^]|[^`\\])*`/y], ["string", string], ["word", /\b(?:const|let|return|await|async|new|if|else|for|of)\b|=>/y], ["call", /[\w$]+(?=\()/y], ["key", /[\w$]+(?=:)/y], ["number", number]],
    jsonc: [["comment", /\/\/[^\n]*/y], ["key", /"[^"\n]*"(?=\s*:)/y], ["string", string], ["number", number]],
    nix: [["comment", /#[^\n]*/y], ["string", string], ["word", /\b(?:true|false|null)\b/y], ["key", /[a-z][\w.-]*(?=\s*=)/iy]],
    console: [["prompt", /^\$ /my], ["call", /(?<=^\$ )\S+/my], ["key", /^ *\d+d\b/my], ["number", /\$\d+(?:\.\d+)?/y]],
    sh: shell,
  };
  const span = (kind, ...content) => { const s = document.createElement("span"); s.className = `k-${kind}`; s.append(...content); return s; };
  // A template here is a shell command with values of the script in it.
  const template = (text) => ["`", ...text.slice(1, -1).split(/(\$\{[^}]*\})/)].flatMap((part) => (part === "`" ? span("string", part) : part.startsWith("${") ? span("word", part) : color(part, shell))).concat(span("string", "`"));
  function color(text, kinds) {
    const out = [];
    let plain = "";
    for (let at = 0; at < text.length;) {
      let kind, found;
      for (const [name, pattern] of kinds) { pattern.lastIndex = at; const hit = pattern.exec(text)?.[0]; if (hit) { kind = name; found = hit; break; } }
      // A name is taken as a whole, so that no rule starts in its middle.
      if (!found) { found = /^\w+|^[^]/.exec(text.slice(at))[0]; plain += found; } else {
        out.push(plain); plain = "";
        out.push(...(kind === "template" ? template(found) : [span(kind, found)]));
      }
      at += found.length;
    }
    return [...out, plain];
  }
  for (const pre of document.querySelectorAll("pre[data-lang]")) { const code = pre.firstElementChild; code.replaceChildren(...color(code.textContent, rules[pre.dataset.lang])); }
})();
