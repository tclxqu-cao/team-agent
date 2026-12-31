// Small, DOM-only subset for public messages. Never interpret pasted HTML or load images.
export const messageRenderer = String.raw`
function inline(node, text) {
  const marks = /\*\*([^*\n]+)\*\*|\x60([^\x60\n]+)\x60|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi;
  let start = 0;
  for (const match of text.matchAll(marks)) {
    node.append(text.slice(start, match.index));
    if (match[1]) make("strong",match[1],node);
    else if (match[2]) make("code",match[2],node);
    else {
      try {
        const url=new URL(match[4]);
        const link=make("a",match[3],node);
        link.href=url.href; link.target="_blank"; link.rel="noopener noreferrer"; link.title=url.hostname;
      } catch { node.append(match[0]) }
    }
    start=match.index+match[0].length;
  }
  node.append(text.slice(start));
}
function messageBody(node, text) {
  const rows=text.split(/\r?\n/);
  const cells=line=>line.trim().replace(/^\||\|$/g,"").split("|").map(cell=>cell.trim());
  let block;
  for(let i=0;i<rows.length;i++){
    const row=rows[i];
    if(!row.trim()){block=null;continue}
    if(/^\x60{3}/.test(row)){
      const start=++i;
      while(i<rows.length&&!/^\x60{3}/.test(rows[i]))i++;
      make("pre",rows.slice(start,i).join("\n"),node);
      block=null;continue;
    }
    if(row.includes("|") && rows[i+1]?.includes("|") && cells(rows[i+1]).every(x=>/^:?-+:?$/.test(x))){
      const table=make("table","",make("div","",node,"table"));
      const addRow=(line,tag)=>{
        const tr=make("tr","",table);
        for(const cell of cells(line))inline(make(tag,"",tr),cell);
      };
      addRow(row,"th");i++;
      while(rows[i+1]?.includes("|"))addRow(rows[++i],"td");
      block=null;continue;
    }
    if(/^#{1,6} /.test(row)){
      inline(make("h3","",node),row.replace(/^#+ /,""));block=null;continue;
    }
    const item=/^\s*([-*]|\d+\.)\s+(.+)/.exec(row);
    const tag=item?(item[1].endsWith(".")?"ol":"ul"):"p";
    if(block?.localName!==tag)block=make(tag,"",node);
    if(item)inline(make("li","",block),item[2]);
    else {if(block.childNodes.length)block.append("\n");inline(block,row)}
  }
}
`;
