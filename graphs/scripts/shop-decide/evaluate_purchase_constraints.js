export default function run(input) {
 function dec(s) { if(!/^\s*\d+(?:\.\d+)?\s*$/.test(s)) throw Error('Invalid decimal'); const [a,b='']=s.trim().split('.'); return [BigInt(a+b),10n**BigInt(b.length)]; }
 function money(s) {const [a,b]=dec(s); if(a*1000000n%b) throw Error('Sub-micro dollar amount'); return a*1000000n/b;}
 function cmp(a,b,op) {const l=a[0]*b[1],r=b[0]*a[1]; return op==='lt'?l<r:op==='lte'?l<=r:op==='eq'?l===r:op==='gte'?l>=r:l>r;}
 function find(s) {const ps=input.catalog.filter(p=>p.shop===s.shop&&p.product===s.product);return ps.length===1?ps[0]:null;}
 // Text facts (kind: quote) match by equality; numbers compare exactly as fractions.
 function qualifies(p,r) {return r.eligibleProducts.some(x=>x.shop===p.shop&&x.product===p.product)&&r.constraints.every(c=>{try{let raw, factor=1n;if(c.factName==='priceUsd'){if(c.unit!=='USD')return false;raw=p.priceUsd;}else{const fs=p.facts.filter(f=>f.name===c.factName);if(fs.length!==1)return false;raw=fs[0].value;if(c.factName==='dataMb'){if(!['MB','GB'].includes(c.unit))return false;if(c.unit==='GB')factor=1024n;}else if(c.unit!=='native')return false;}const num=/^\s*\d+(?:\.\d+)?\s*$/;if(!num.test(String(raw))||!num.test(String(c.value)))return c.operator==='eq'&&c.unit==='native'&&String(raw).trim().toLowerCase()===String(c.value).trim().toLowerCase();const target=dec(c.value);target[0]*=factor;return cmp(dec(raw),target,c.operator);}catch{return false;}});}
 const budget=money(input.budgetUsd);
 const evaluations=input.alternatives.map(a=>{let total=0n,known=true,constraints=true,provenance=true,cheapest=a.steps.length>0;const covered=new Set();
 a.steps.forEach((s,i)=>{const p=find(s);if(!p){known=false;constraints=false;provenance=false;cheapest=false;return;}total+=money(p.priceUsd);
 const rs=input.requests.filter(r=>r.assignments.some(x=>x.alternativeId===a.id&&x.stepIndex===i));
 if(rs.length!==1){constraints=false;cheapest=false;}else{const r=rs[0];if(covered.has(r.id)){constraints=false;cheapest=false;}covered.add(r.id);if(!qualifies(p,r)){constraints=false;cheapest=false;}else if(input.catalog.some(q=>qualifies(q,r)&&money(q.priceUsd)<money(p.priceUsd)))cheapest=false;}
 const names=new Set(p.params.map(x=>x.name)),seen=new Set();for(const v of s.inputs){if(!names.has(v.name)||seen.has(v.name)||!v.value||v.value.length>100||/[\u0000-\u001f\u007f]/.test(v.value)||!input.task.includes(v.value))provenance=false;seen.add(v.name);}for(const n of names)if(!seen.has(n))provenance=false;
 });
 return {id:a.id,constraintsMet:known&&constraints,withinBudget:known&&total<=budget,inputProvenanceValid:provenance,cheapestEligible:cheapest};});
 return {evaluations};
}
