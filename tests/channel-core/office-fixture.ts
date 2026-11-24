import {execFileSync} from 'node:child_process'
export function archive(entries:Record<string,string>){
  return execFileSync('python3',['-I','-S','-c',[
    'import io,json,sys,zipfile','out=io.BytesIO()',
    'with zipfile.ZipFile(out,"w",zipfile.ZIP_DEFLATED) as z:',
    ' for k,v in json.load(sys.stdin).items(): z.writestr(k,v)',
    'sys.stdout.buffer.write(out.getvalue())'
  ].join('\n')],{input:JSON.stringify(entries)})
}
export const word=(xml='<doc><p><t>OFFICE_FIXTURE</t></p></doc>')=>archive({'[Content_Types].xml':'<Types/>','word/document.xml':xml})
const rel=(id:string,type:string,target:string)=>'<Relationship Id="'+id+'" Type="urn:test/'+type+'" Target="'+target+'"/>'
export const book=()=>archive({'[Content_Types].xml':'<Types/>',
  'xl/workbook.xml':'<workbook xmlns:r="urn:test"><sheet name="Example" r:id="rA"/></workbook>',
  'xl/_rels/workbook.xml.rels':'<Relationships>'+rel('rA','worksheet','worksheets/sheet2.xml')+'</Relationships>',
  'xl/sharedStrings.xml':'<sst><si><t>shared</t></si></sst>',
  'xl/worksheets/sheet2.xml':'<worksheet><c r="A1" t="s"><v>0</v></c><c r="B2" t="inlineStr"><is><t>inline</t></is></c><c r="C2"><f>1+1</f><v>2</v></c><c r="D3"><f>X()</f></c></worksheet>'})
export const slides=()=>archive({'[Content_Types].xml':'<Types/>',
  'ppt/presentation.xml':'<presentation xmlns:r="urn:test"><sldId r:id="b"/><sldId r:id="a"/></presentation>',
  'ppt/_rels/presentation.xml.rels':'<Relationships>'+rel('a','slide','slides/slide1.xml')+rel('b','slide','slides/slide2.xml')+'</Relationships>',
  'ppt/slides/slide1.xml':'<s><p><t>second</t></p></s>','ppt/slides/slide2.xml':'<s><p><t>first</t></p></s>'})
