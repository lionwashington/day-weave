import {createInterface,moveCursor,clearScreenDown,cursorTo} from 'node:readline'
import {stripVTControlCharacters} from 'node:util'

// Only user-visible conversation. Never render thoughts, raw tool arguments or results.
export const safe=text=>stripVTControlCharacters(String(text)).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'')
export function paneConsole(input=process.stdin,out=process.stdout){
  const tty=!!(input.isTTY&&out.isTTY)
  const rl=createInterface({input,output:tty?out:undefined,terminal:tty,prompt:'› ',historySize:0})
  let full=tty,tail='',painted=0,timer,streaming=false
  function erase(){
    if(!tty)return
    const rows=(rl.getCursorPos()?.rows||0)+painted
    cursorTo(out,0);if(rows)moveCursor(out,0,-rows);clearScreenDown(out);painted=0
  }
  function draw(){
    if(!tty)return
    if(full&&streaming&&tail){
      const n=Math.max(1,Math.floor(((out.columns||80)-6)/2))
      out.write('… '+[...tail].slice(-n).join('')+'\n');painted=1
    }
    rl.prompt(true)
  }
  function write(s){erase();out.write(safe(s)+'\n');draw()}
  function flush(){clearTimeout(timer);timer=undefined;erase();draw()}
  function delta(s){
    if(!full)return
    streaming=true;tail+=safe(s)
    const last=tail.lastIndexOf('\n')
    if(last>=0){const lines=tail.slice(0,last);tail=tail.slice(last+1);write(lines)}
    if(!timer)timer=setTimeout(flush,100)
  }
  function end(){
    clearTimeout(timer);timer=undefined;streaming=false
    const last=tail;tail='';if(last)write(last);else flush()
  }
  draw()
  return {rl,write,delta,end,show:()=>full,view(v){end();full=v;write(v?'Conversation visible in this pane.':'Private view: conversation hidden; status and controls remain.')},
    close(){clearTimeout(timer);rl.close()}}
}
