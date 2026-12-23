import { spawn } from 'node:child_process';

// Optional bounded helper. No shell, inherited Discord credentials, archive extraction or external links.
const script = `
import io, sys, json, zipfile, re, xml.etree.ElementTree as ET
if sys.platform != 'win32':
    import resource
    resource.setrlimit(resource.RLIMIT_CPU, (4,4))
    if sys.platform.startswith('linux'):
        resource.setrlimit(resource.RLIMIT_AS, (256*1024**2,256*1024**2))
data=io.BytesIO(sys.stdin.buffer.read(393217))
def lines():
    if sys.argv[1]=='application/pdf':
        from pypdf import PdfReader
        for i,p in enumerate(PdfReader(data,strict=True).pages):
            if i>=20: break
            yield p.extract_text() or ''
        return
    with zipfile.ZipFile(data) as z:
        members=z.infolist()
        if len(members)>500 or sum(x.file_size for x in members)>8000000: raise ValueError()
        for x in members:
            if not re.fullmatch(r'(word/document|ppt/slides/slide[0-9]+|xl/sharedStrings|xl/worksheets/sheet[0-9]+)\\.xml',x.filename): continue
            b=z.read(x).decode('utf-8-sig')
            if '<!DOCTYPE' in b.upper() or '<!ENTITY' in b.upper() or chr(0) in b: raise ValueError()
            for node in ET.fromstring(b).iter():
                if node.tag.split('}')[-1] in ('t','v') and node.text: yield node.text
parts=[]; size=0
for line in lines():
    size+=len(line)+1
    parts.append(line)
    if size>16000: break
print(json.dumps({'status':'text_preview','text':'\\n'.join(parts)[:16000],'limit_chars':16000},ensure_ascii=False))
`;

export function extractDocument(base64, mime) {
  return new Promise(resolve => {
    const fail = () => resolve({status:'parser_unavailable_or_invalid'});
    const child = spawn('python3',['-I','-B','-X','utf8','-c',script,mime],{
      env:{PATH:process.env.PATH}, stdio:['pipe','pipe','ignore'], timeout:6000, killSignal:'SIGKILL',
    });
    let data='';
    child.on('error',fail);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',s=>{data+=s; if(data.length>110000) child.kill('SIGKILL');});
    child.on('close',code=>{try { if(code) fail(); else resolve(JSON.parse(data)); } catch {fail();}});
    child.stdin.on('error',fail);
    child.stdin.end(Buffer.from(base64,'base64'));
  });
}
