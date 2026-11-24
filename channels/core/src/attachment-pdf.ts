import {spawn} from 'node:child_process'

// Only these fixed messages can cross the channel boundary. Parser stderr
// can contain the document, file paths, account names or passwords.
export class AttachmentError extends Error {}
const pagesLimit=48, outputLimit=1024*1024
let active=0

export async function pdfExcerpt(data:Buffer,budget:number){
  if(!data.subarray(0,5).equals(Buffer.from('%PDF-')))throw new AttachmentError('附件不是有效的 PDF，未送入模型。')
  if(active>=2)throw new AttachmentError('PDF 读取器繁忙，本条未送入模型，请稍后重试。')
  if(budget<1)throw new AttachmentError('本条消息的 PDF 文字总量超限，请分开发送。')
  active++
  try{
    const raw=await new Promise<string>((resolve,reject)=>{
      const args=['-q','-enc','UTF-8','-f','1','-l',String(pagesLimit+1),'-','-']
      // Stdin only: neither the sender's filename nor document text is argv.
      const linux=process.platform==='linux'
      const child=spawn(linux?'prlimit':'pdftotext',linux?['--as=671088640','--cpu=8','--nofile=64','--','pdftotext',...args]:args,
        {cwd:'/',env:{PATH:'/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',LANG:'C'},stdio:['pipe','pipe','ignore']})
      const parts:Buffer[]=[];let size=0
      const fail=(msg:string)=>{child.kill('SIGKILL');reject(new AttachmentError(msg))}
      const timer=setTimeout(()=>fail('PDF 读取超时，未送入模型；可拆分后再发。'),12000)
      child.once('error',()=>{clearTimeout(timer);reject(new AttachmentError('本机 PDF 读取器不可用，未送入模型。'))})
      child.stdin.on('error',()=>{/* child exit reports the failure; never log raw data */})
      child.stdout.on('data',(b:Buffer)=>{size+=b.length;if(size>outputLimit){fail('PDF 解码输出超限，未送入模型；请拆分文件。');return}parts.push(b)})
      child.once('close',(code,signal)=>{
        clearTimeout(timer)
        if(code===127||code===126)reject(new AttachmentError('本机 PDF 读取器不可用，未送入模型。'))
        else if(code===3)reject(new AttachmentError('PDF 受密码或复制权限保护，未送入模型。'))
        else if(code!==0||signal)reject(new AttachmentError('PDF 无法读取（可能已加密、损坏或超出资源限制），未送入模型。'))
        else resolve(Buffer.concat(parts).toString('utf8'))
      })
      child.stdin.end(data)
    })
    const pages=raw.split('\f');if(!pages.at(-1)?.trim())pages.pop()
    let truncated=pages.length>pagesLimit, left=budget, used=0
    const extracted:{page:number,text:string}[]=[]
    for(const [i,page] of pages.slice(0,pagesLimit).entries()){
      const s=page.replace(/[\u0000-\u0008\u000b\u000e-\u001f]/g,'').trim()
      if(left===0){truncated=true;break}
      const text=s.slice(0,left);extracted.push({page:i+1,text});used+=text.length;left-=text.length
      if(text.length<s.length)truncated=true
    }
    if(!used)throw new AttachmentError('PDF 可读取，但所检查页面没有可提取的文字（可能是扫描件）。未运行 OCR，未送入模型；请发送页面图片或含文字层的 PDF。')
    return {pages:extracted,truncated,used}
  }finally{active--}
}
