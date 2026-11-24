import {execFile} from 'node:child_process'
import {extname} from 'node:path'
import {AttachmentError} from './attachment-pdf.ts'

// Embedded because the deployed daemon is a single esbuild bundle. No pip,
// office suite, subprocess shell, archive extraction, links, macros or network.
const archiveReader = String.raw`
import io, json, posixpath, sys, zipfile
import xml.etree.ElementTree as ET
limit=int(sys.argv[1]); expected=sys.argv[2]
parts=[]; used=0; truncated=False; decoded=0
class Done(Exception): pass
def add(s):
    global used,truncated
    n=limit-used
    parts.append(s[:n]); used+=min(n,len(s))
    if len(s)>n: truncated=True; raise Done()
class NoDTD(ET.TreeBuilder):
    def doctype(self,*args): raise ValueError()
def xml(name):
    global decoded
    info=z.getinfo(name); decoded+=info.file_size
    if info.file_size>8*1024**2 or decoded>20*1024**2: raise ValueError()
    return ET.fromstring(z.read(info),parser=ET.XMLParser(target=NoDTD()))
def tag(e): return e.tag.rsplit('}',1)[-1]
def children(e,name): return (n for n in e.iter() if tag(n)==name)
def text(e): return ''.join(n.text or '' for n in children(e,'t'))
def linked(part,typ,node,folder):
    parent,base=posixpath.split(part)
    rels={}
    for r in xml(parent+'/_rels/'+base+'.rels'):
        if r.get('TargetMode','Internal')!='Internal' or not r.get('Type','').endswith('/'+typ): continue
        target=r.get('Target','')
        path=posixpath.normpath(target[1:] if target.startswith('/') else posixpath.join(parent,target))
        if path.startswith(parent+'/'+folder+'/') and path.endswith('.xml') and path in names:
            rels[r.get('Id')]=path
    for n in children(xml(part),node):
        rid=next((v for k,v in n.attrib.items() if k.endswith('}id')),None)
        if rid not in rels: raise ValueError()
        yield n,rels[rid]
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read(10*1024**2+1))) as z:
    infos=z.infolist(); names=set(z.namelist())
    if len(infos)>2048 or len(names)!=len(infos) or sum(i.file_size for i in infos)>64*1024**2: raise ValueError()
    if any(i.flag_bits&1 or '..' in i.filename.split('/') or '\\' in i.filename or i.filename.startswith('/') or any(ord(c)<32 for c in i.filename) for i in infos): raise ValueError()
    forms=[k for k,p in [('docx','word/document.xml'),('xlsx','xl/workbook.xml'),('pptx','ppt/presentation.xml')] if p in names]
    if len(forms)>1 or (forms and '[Content_Types].xml' not in names): raise ValueError()
    kind=forms[0] if forms else 'zip'
    if expected in ('docx','xlsx','pptx') and expected!=kind: raise ValueError()
    try:
        if kind=='zip':
            for i in infos:
                if not i.is_dir(): add(i.filename+'\n')
        elif kind=='docx':
            for p in children(xml('word/document.xml'),'p'):
                s=text(p)
                if s: add(s+'\n')
        elif kind=='pptx':
            for idx,(_,name) in enumerate(linked('ppt/presentation.xml','slide','sldId','slides'),1):
                add('[Slide '+str(idx)+']\n')
                for p in children(xml(name),'p'):
                    s=text(p)
                    if s: add(s+'\n')
        else:
            strings=[text(s) for s in children(xml('xl/sharedStrings.xml'),'si')] if 'xl/sharedStrings.xml' in names else []
            for sh,name in linked('xl/workbook.xml','worksheet','sheet','worksheets'):
                add('[Sheet '+sh.get('name','')+']\n')
                for cell in children(xml(name),'c'):
                    ref=cell.get('r','?'); typ=cell.get('t','n')
                    val=next((v.text or '' for v in cell if tag(v)=='v'),'')
                    if typ=='inlineStr': val=text(cell)
                    if typ=='s':
                        if not val.isascii() or not val.isdecimal() or int(val)>=len(strings): raise ValueError()
                        val=strings[int(val)]
                    if any(tag(v)=='f' for v in cell): val=(val+' [cached]' if val else '[formula: no cached value]')
                    if val: add(ref+'='+val+'\n')
    except Done: pass
    print(json.dumps(dict(kind=kind,text=''.join(parts),truncated=truncated),ensure_ascii=True))
`
export type DocumentText = {kind:'text'|'docx'|'xlsx'|'pptx'|'zip',text:string,truncated:boolean}
let readers=0
const textExt=new Set('txt text md markdown csv tsv json jsonl ndjson yaml yml xml html htm log ini toml rst srt vtt css js mjs cjs jsx ts tsx py sh rb go rs java c cpp h sql conf properties ics'.split(' '))
const office=new Set(['docx','xlsx','pptx','zip'])
const unsupported=()=>new AttachmentError('附件格式不支持或文件标识无效，未送入模型。可发送文字、PDF、DOCX、XLSX、PPTX、ZIP 目录或图片。')
export async function documentExcerpt(b:Buffer,path:string,budget:number):Promise<DocumentText>{
  const ext=extname(path).toLowerCase().slice(1)
  if(budget<1)throw new AttachmentError('附件文字总量超限，请分开发送。')
  if(b.length>=4 && [0x04034b50,0x06054b50].includes(b.readUInt32LE(0))){
    if(readers>=2)throw new AttachmentError('文档读取器繁忙，未送入模型，请稍后重试。')
    readers++
    try{
      const linux=process.platform==='linux'
      const args=['-I','-S','-c',archiveReader,String(budget),office.has(ext)?ext:'']
      const result=await new Promise<string>((yes,no)=>{
        const child=execFile(linux?'prlimit':'python3',linux?['--as=402653184','--cpu=6','--nofile=64','--','python3',...args]:args,
          {cwd:'/',env:{PATH:'/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',LANG:'C'},timeout:9000,killSignal:'SIGKILL',maxBuffer:1024*1024},
          (err,out)=>err?no(new AttachmentError('Office/ZIP 读取失败：文件损坏、加密、超限或本机读取器不可用；未送入模型。')):yes(out))
        child.stdin?.on('error',()=>{});child.stdin?.end(b)
      })
      const v=JSON.parse(result)
      if(!office.has(v.kind)||typeof v.text!=='string'||!v.text.trim())throw new AttachmentError('文件中没有可读取的正文、单元格或目录条目，未送入模型。')
      return {...v,text:v.text.slice(0,budget),truncated:v.truncated||v.text.length>budget}
    }finally{readers--}
  }
  // A named binary document must never become "text" simply because a broken
  // file contains printable characters. Extensionless Lark resources are sniffed.
  if(ext&&!textExt.has(ext)&&ext!=='bin')throw unsupported()
  const enc=b[0]===0xff&&b[1]===0xfe?'utf-16le':b[0]===0xfe&&b[1]===0xff?'utf-16be':'utf-8'
  let text:string
  try{text=new TextDecoder(enc,{fatal:true}).decode(b)}catch{throw unsupported()}
  if(/[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/.test(text)||!text.trim())throw unsupported()
  return {kind:'text',text:text.slice(0,budget),truncated:text.length>budget}
}
