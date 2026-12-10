// Used at both ends of the private host socket. Never log or visit the URL.
const root='https://accounts.google.com/v3/signin/continue'
export function verificationUrl(raw){
  if(typeof raw!=='string'||raw.length>2048||!raw.startsWith(root+'?')||/[^\x21-\x7e]|[\\#]/.test(raw))return null
  let u;try{u=new URL(raw)}catch{return null}
  const q=u.searchParams,keys=[...q.keys()]
  if(new Set(keys).size!==keys.length||keys.some(k=>!['plt','continue','sarp','scc','flowName','authuser'].includes(k))||
     !q.get('plt')||q.get('continue')!=='https://developers.google.com/gemini-code-assist/auth/auth_success_gemini')return null
  return raw
}

// A future CLI might stream the URL as text. Don't send it to transcripts,
// a group, a CC, or a stream preview, including when split between chunks.
export function privateLinkFilter(emit){
  let pending='',hiding=false
  function push(s,final=false){
    let v=pending+s;pending=''
    while(v){
      if(hiding){
        const i=v.search(/[\s<>"')\]]/);if(i<0)return
        hiding=false;v=v.slice(i);continue
      }
      const i=v.indexOf(root)
      if(i>=0){if(i)emit(v.slice(0,i));emit('[Google 验证链接]');v=v.slice(i+root.length);hiding=true;continue}
      let n=final?0:Math.min(root.length-1,v.length)
      while(n&&!root.startsWith(v.slice(-n)))n--
      if(n)pending=v.slice(-n)
      if(v.length>n)emit(v.slice(0,v.length-n))
      return
    }
  }
  return {write:s=>push(s),end:()=>push('',true)}
}
