import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
const local=createRequire(import.meta.url)
const hash=createHash('sha256').update(readFileSync(new URL('./package-lock.json',import.meta.url))).digest('hex')
export function dep(name){
 let path
 try{path=local.resolve(name)}catch(err){
   if(!process.env.KA_HOME)throw err
   path=createRequire(join(process.env.KA_HOME,'lib/antigravity-acp',hash,'package.json')).resolve(name)
 }
 return local(path)
}
