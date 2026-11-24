// Valid, synthetic PDF with a classic cross-reference table. No external files.
export function syntheticPdf(labels:string[]){
  const objects=['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count '+labels.length+' /Kids ['+labels.map((_,i)=>(4+2*i)+' 0 R').join(' ')+'] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  for(const [i,s] of labels.entries()){
    if(!/^[A-Za-z0-9 _-]*$/.test(s))throw Error('invalid fixture label')
    const stream='BT /F1 12 Tf 20 80 Td ('+s+') Tj ET\n'
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 100] /Resources << /Font << /F1 3 0 R >> >> /Contents '+(5+2*i)+' 0 R >>',
      '<< /Length '+stream.length+' >>\nstream\n'+stream+'endstream')
  }
  let b='%PDF-1.4\n';const pos=[0]
  for(const [i,o] of objects.entries()){pos.push(b.length);b+=(i+1)+' 0 obj\n'+o+'\nendobj\n'}
  const x=b.length
  b+='xref\n0 '+pos.length+'\n0000000000 65535 f \n'+pos.slice(1).map(v=>String(v).padStart(10,'0')+' 00000 n \n').join('')
  return Buffer.from(b+'trailer\n<< /Size '+pos.length+' /Root 1 0 R >>\nstartxref\n'+x+'\n%%EOF\n')
}
