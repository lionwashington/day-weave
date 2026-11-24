import {readFile,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual} from 'node:util'
export async function todoReview(cwd,ka,args,{display=true}={}){
 const invalid={outcome:'invalid'}
 try{
  if(!args||Object.keys(args).some(k=>!['expected_hash','task'].includes(k)))return invalid
  const file=join(cwd,'memory/topics/todo.md')
  if(await realpath(file)!==file)return invalid
  const {parseBoard,updateTask}=await import(pathToFileURL(join(ka,'kb/ops/todo-plan.mjs')))
  updateTask(file,args.task,args.expected_hash,{apply:false})
  const b=parseBoard(await readFile(file,'utf8'))
  if(b.source_hash!==args.expected_hash)return invalid
  const after=args.task,before=b.tasks.find(t=>t.id===after.id)
  const keys=[...new Set([...Object.keys(before),...Object.keys(after)])].sort()
  const val=(t,k)=>Object.hasOwn(t,k)?JSON.stringify(t[k]):'（未设置）'
  const changes=keys.filter(k=>!isDeepStrictEqual(before[k],after[k])||Object.hasOwn(before,k)!==Object.hasOwn(after,k))
  if(!changes.length)return {outcome:'unchanged'}
  const text=changes.map(k=>JSON.stringify(k)+': '+val(before,k)+' → '+val(after,k)).join('\n')
  if(display&&(text.length>3000||/[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(text)))return invalid
  return {target:after.id,text}
 }catch{return invalid}
}
