// A 1×1 PNG and a complete single-page PDF, both generated without OS input.
export const screenshot = {
  name: '截图.png', type: 'image/png',
  bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
};

export function documentFixture(label = 'B') {
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  const stream = '0 0 12 12 re f\n';
  for (const body of [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 20 20] /Resources << >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`
  ]) {
    offsets.push(pdf.length);
    pdf += `${offsets.length} 0 obj\n${body}\nendobj\n`;
  }
  const offset = pdf.length;
  pdf += 'xref\n0 5\n0000000000 65535 f \n';
  for (const value of offsets) pdf += `${String(value).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Root 1 0 R /Size 5 >>\n% ${label}\nstartxref\n${offset}\n%%EOF\n`;
  return {name: '资料 1.pdf', type: 'application/pdf', bytes: Buffer.from(pdf)};
}
