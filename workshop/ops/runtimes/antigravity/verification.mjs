import {join} from 'node:path'
import {statSync} from 'node:fs'
import {verificationUrl} from './verification-url.mjs'

export const looksLikeChallenge=body=>/(?:^|\n)\s*(?:⚠️?\s*)?Verification Required\s*(?:$|\n)/i.test(body)
export function providerChallenge(bytes){
  // The native typed error step contains protobuf framing and one or more
  // JSON renderings of the provider envelope; never parse text from messages.
  const str=Buffer.from(bytes).toString('utf8'),start=/\{\s*"error"\s*:/g
  for(const m of str.matchAll(start)){
    let depth=0,string=false,escaped=false
    for(let i=m.index;i<str.length;i++){
      const ch=str[i]
      if(string){if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')string=false;continue}
      if(ch==='"')string=true
      else if(ch==='{')depth++
      else if(ch==='}'&&!--depth){
        let e;try{e=JSON.parse(str.slice(m.index,i+1)).error}catch{break}
        const info=Array.isArray(e?.details)&&e.details.find(d=>d?.['@type']==='type.googleapis.com/google.rpc.ErrorInfo'&&
          d.domain==='cloudcode-pa.googleapis.com'&&d.reason==='VALIDATION_REQUIRED')
        if(e?.code===403&&e.status==='PERMISSION_DENIED'&&info)return {url:verificationUrl(info.metadata?.validation_url)}
        break
      }
    }
  }
  return null
}

export function conversationStore(profiles,id){
  if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))return null
  for(const home of profiles){
    const path=join(home,'.gemini/antigravity-cli/conversations',id+'.db')
    try{const s=statSync(path);if(s.isFile()&&s.uid===process.getuid()&&!(s.mode&0o077))return path}catch{}
  }
  return null
}
// Primary-key lookups only. Never write, scan conversation text or open a
// model-supplied file. sqlite is lazy so older runtimes can still run turns.
export async function nativeSteps(path,after){
  if(!path)return null
  let db
  try{
    const {DatabaseSync}=await import('node:sqlite')
    db=new DatabaseSync(path,{readOnly:true})
    if(after===undefined)return db.prepare('SELECT max(idx) AS n FROM steps').get().n??-1
    const r=db.prepare('SELECT idx,step_type FROM steps ORDER BY idx DESC LIMIT 1').get()
    if(!r||r.idx<=after)return null
    if(r.step_type!==17)return {type:r.step_type}
    const bytes=db.prepare('SELECT step_payload FROM steps WHERE idx=? AND length(step_payload)<=65536').get(r.idx)?.step_payload
    const date=bytes&&Buffer.from(bytes).toString('utf8').match(/"Date"\s*:\s*\[\s*"([^"]{20,50} GMT)"\s*\]/)?.[1]
    return {type:17,challenge:bytes&&providerChallenge(bytes),at:date?Date.parse(date):NaN}
  }catch{return null}finally{db?.close()}
}

export async function lookupChallenge(pathFor,baseline,{since,until=Date.now()+35000,pause=ms=>new Promise(r=>setTimeout(r,ms))}={}){
  // A pre-existing DB that couldn't be read must never fall back to old rows.
  if(baseline===null)return null
  do{
    const r=await nativeSteps(pathFor(),baseline)
    if(r?.type===17&&(!since||(r.at>=since-1500&&r.at<=Date.now()+1500)))return r.challenge??null
    if(r?.type===15)return null // native model answer, not a provider error
    if(Date.now()>=until)break
    await pause(350)
  }while(true)
  return null
}
