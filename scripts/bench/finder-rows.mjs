// Cua Driver's Markdown emits the folder value and disclosure as siblings
// under an unnamed AXRow. Bind them to that row by indentation, never by the
// shared disclosure identifier or by an index carried over from a prior read.
export function finderListRows(tree='') {
  const stack=[], result=[];
  for (const line of tree.split('\n')) {
    const m=/^(\s*)- (?:\[(\d+)\] )?(AX\w+)\b(.*)$/.exec(line);
    if(!m) continue;
    const [,space,index,role,tail]=m, indent=space.length;
    while(stack.length&&stack.at(-1).indent>=indent) stack.pop();
    const parent=stack.at(-1);
    const outline=role==='AXOutline'?/^\s*\(list view\)/i.test(tail):parent?.outline===true;
    let row=parent?.row;
    if(role==='AXRow') {
      row=outline?{values:[],triangles:[]}:undefined;
      if(row)result.push(row);
    } else if(row&&role==='AXTextField') {
      const value=/^\s*=\s*("(?:[^"\\]|\\.)*")/.exec(tail)?.[1];
      if(value!==undefined)row.values.push(JSON.parse(value));
    } else if(row&&role==='AXDisclosureTriangle') {
      const press=/\bactions=\[[^\]]*\bpress\b/.test(tail)&&!/\benabled=false\b|\bdisabled(?:=true)?\b/.test(tail);
      row.triangles.push({index:index===undefined?undefined:Number(index),press});
    }
    stack.push({indent,outline,row});
  }
  return result;
}
export function finderDisclosure(tree,folder) {
  const rows=finderListRows(tree).filter(row=>row.values.length===1&&row.values[0]===folder);
  if(rows.length!==1||rows[0].triangles.length!==1)return;
  const [{index,press}]=rows[0].triangles;
  if(press&&Number.isInteger(index))return index;
}
export function uniqueFinderFolder(tree,folder) {
  return finderListRows(tree).filter(row=>row.values.length===1&&row.values[0]===folder).length===1;
}
