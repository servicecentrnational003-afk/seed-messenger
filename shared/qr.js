// Матрица QR-кода для приглашения. Общая для интерфейса и тестов.
export function qrModules(qrcode, text) {
  const qr = qrcode(0, 'M'); // версия подбирается автоматически, коррекция ошибок M (~15%)
  qr.addData(text, 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  const rows = [];
  for (let r = 0; r < size; r++) {
    const row = [];
    for (let c = 0; c < size; c++) row.push(qr.isDark(r, c));
    rows.push(row);
  }
  return { size, rows };
}
