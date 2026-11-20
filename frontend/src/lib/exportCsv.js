/* CSV download of the incidents the current page shows. */

function csvCell(value) {
  const text = value == null ? '' : String(value);
  return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function slug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export function incidentsCsv(incidents, deductionOf) {
  const rows = [['date', 'time', 'event_id', 'violation', 'severity', 'zone', 'camera', 'shift', 'points', 'score_after', 'clip']];
  incidents.forEach((incident) => {
    rows.push([
      incident.date, incident.time, incident.id, incident.type, incident.severity, incident.zone, incident.camera,
      incident.shift, deductionOf(incident), incident.scoreAfter, incident.clip ? 'yes' : 'no',
    ]);
  });
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export function exportFileName(parts) {
  return parts.filter(Boolean).map(slug).join('_') + '.csv';
}

export function downloadText(text, fileName, type = 'text/csv') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
