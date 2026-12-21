// Render BENCHMARK_REPORT.html to BENCHMARK_REPORT.pdf with headless Chromium.
//   node benchmark/reports/make_pdf.cjs
const { chromium } = require('playwright');
const path = require('path');
(async () => {
  const root = path.resolve(__dirname, '..');
  const b = await chromium.launch();
  const p = await b.newPage();
  await p.goto('file://' + path.join(root, 'BENCHMARK_REPORT.html'), { waitUntil: 'load' });
  await p.pdf({ path: path.join(root, 'BENCHMARK_REPORT.pdf'), format: 'A4', landscape: true, printBackground: true,
    margin: { top: '12mm', bottom: '14mm', left: '10mm', right: '10mm' }, displayHeaderFooter: true,
    headerTemplate: '<div style="font-size:8px;width:100%;text-align:center;color:#666">Historical replay benchmark: SIMULATED computing on historical orbits and measured space weather. Not flight data.</div>',
    footerTemplate: '<div style="font-size:8px;width:100%;text-align:center;color:#666"><span class="pageNumber"></span> / <span class="totalPages"></span></div>' });
  await b.close();
  console.log('wrote BENCHMARK_REPORT.pdf');
})();
