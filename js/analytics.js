import { db } from './core/db.js';
import { computeSyllabusSummary } from './syllabus.js';
import { getStudySeries } from './study-log.js';

let chartJsPromise = null;
const activeCharts = new Map();

export function loadChartJs() {
  if (window.Chart) return Promise.resolve(window.Chart);
  if (chartJsPromise) return chartJsPromise;

  chartJsPromise = new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = './vendor/chart.js/chart.umd.min.js';
    s.async = true;
    s.onload = () => resolve(window.Chart || null);
    s.onerror = () => resolve(null);
    document.head.appendChild(s);
  });

  return chartJsPromise;
}

export function destroyAllCharts() {
  for (const ch of activeCharts.values()) {
    try { ch.destroy(); } catch {}
  }
  activeCharts.clear();
}

function mountChart(key, canvasEl, config) {
  if (!canvasEl || !window.Chart) return null;
  if (activeCharts.has(key)) {
    activeCharts.get(key).destroy();
    activeCharts.delete(key);
  }
  const instance = new window.Chart(canvasEl.getContext('2d'), config);
  activeCharts.set(key, instance);
  return instance;
}

export async function getAnalyticsSnapshot(activeTrackId = null) {
  const [attempts, sessions, allNodes, mistakes, formulas, externalTests] = await Promise.all([
    db.getAll('attempts'),
    db.getAll('sessions'),
    activeTrackId ? db.getByIndex('syllabus', 'trackId', activeTrackId) : db.getAll('syllabus'),
    db.getAll('mistakes'),
    db.getAll('formulas'),
    db.getAll('insights')
  ]);

  const sortedAttempts = attempts.sort((a, b) => (a.submittedAt || 0) - (b.submittedAt || 0));
  const avgPct = sortedAttempts.length
    ? Math.round(sortedAttempts.reduce((sum, a) => sum + (a.percentage || 0), 0) / sortedAttempts.length)
    : 0;
  const avgAccuracy = sortedAttempts.length
    ? Math.round(sortedAttempts.reduce((sum, a) => sum + (a.accuracy || 0), 0) / sortedAttempts.length)
    : 0;

  const totalStudyHours = Math.round((sessions.reduce((sum, s) => sum + (s.durationSec || 0), 0) / 3600) * 10) / 10;
  const syllabusSummary = computeSyllabusSummary(allNodes);
  const study14 = await getStudySeries(14);
  const extMocks = externalTests.filter((i) => i.kind === 'external-test');

  const secAgg = new Map();
  for (const att of sortedAttempts) {
    for (const st of att.sectionStats || []) {
      if (!secAgg.has(st.section)) {
        secAgg.set(st.section, { section: st.section, score: 0, maxScore: 0, correct: 0, attempted: 0 });
      }
      const row = secAgg.get(st.section);
      row.score += st.score || 0;
      row.maxScore += st.maxScore || 0;
      row.correct += st.correct || 0;
      row.attempted += st.attempted || 0;
    }
  }

  const sectionPerformance = Array.from(secAgg.values()).map((r) => ({
    section: r.section,
    accuracy: r.attempted > 0 ? Math.round((r.correct / r.attempted) * 100) : 0,
    scorePct: r.maxScore > 0 ? Math.round((r.score / r.maxScore) * 100) : 0
  }));

  const scatterCorrect = [];
  const scatterWrong = [];
  const scatterSkipped = [];
  let qSeq = 1;
  for (const att of sortedAttempts.slice(-3)) {
    for (const pq of att.perQuestion || []) {
      const pt = { x: qSeq++, y: Number(pq.timeSec || 0) };
      if (pq.status === 'correct') scatterCorrect.push(pt);
      else if (pq.status === 'incorrect') scatterWrong.push(pt);
      else scatterSkipped.push(pt);
    }
  }

  return {
    attempts: sortedAttempts,
    avgPct,
    avgAccuracy,
    totalStudyHours,
    syllabusSummary,
    study14,
    sectionPerformance,
    scatter: { scatterCorrect, scatterWrong, scatterSkipped },
    mistakeCount: mistakes.length,
    formulaCount: formulas.length,
    externalTestCount: extMocks.length
  };
}

export async function renderAnalyticsCharts(containerEl, snap) {
  const Chart = await loadChartJs();
  if (!Chart) {
    containerEl.querySelectorAll('.chart-box').forEach((box) => {
      box.innerHTML = '<div class="muted-small" style="padding:20px; text-align:center">Chart.js offline bundle not loaded yet (run <code>npm run vendor</code> in CI).</div>';
    });
    return;
  }

  const scoreCanvas = containerEl.querySelector('#chart-score-line');
  if (scoreCanvas && snap.attempts.length) {
    mountChart('scoreLine', scoreCanvas, {
      type: 'line',
      data: {
        labels: snap.attempts.map((a, i) => `#${i + 1} ${new Date(a.submittedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`),
        datasets: [
          { label: 'Net Score %', data: snap.attempts.map((a) => a.percentage || 0), borderColor: '#1D4ED8', backgroundColor: 'rgba(29, 78, 216, 0.12)', fill: true, tension: 0.25 },
          { label: 'Accuracy %', data: snap.attempts.map((a) => a.accuracy || 0), borderColor: '#15803D', borderDash: [5, 4], fill: false, tension: 0.25 }
        ]
      },
      options: { responsive: true, maintainAspectRatio: false, scales: { y: { min: 0, max: 100 } } }
    });
  }

  const scatterCanvas = containerEl.querySelector('#chart-time-scatter');
  if (scatterCanvas && (snap.scatter.scatterCorrect.length || snap.scatter.scatterWrong.length || snap.scatter.scatterSkipped.length)) {
    mountChart('timeScatter', scatterCanvas, {
      type: 'scatter',
      data: {
        datasets: [
          { label: 'Correct', data: snap.scatter.scatterCorrect, backgroundColor: '#15803D' },
          { label: 'Incorrect', data: snap.scatter.scatterWrong, backgroundColor: '#B91C1C' },
          { label: 'Skipped', data: snap.scatter.scatterSkipped, backgroundColor: '#B45309' }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          x: { title: { display: true, text: 'Question Sequence (Recent Attempts)' } },
          y: { title: { display: true, text: 'Seconds Spent' }, beginAtZero: true }
        }
      }
    });
  }

  const secCanvas = containerEl.querySelector('#chart-section-bar');
  if (secCanvas && snap.sectionPerformance.length) {
    mountChart('sectionBar', secCanvas, {
      type: 'bar',
      data: {
        labels: snap.sectionPerformance.map((s) => s.section),
        datasets: [
          { label: 'Accuracy %', data: snap.sectionPerformance.map((s) => s.accuracy), backgroundColor: '#2563EB' },
          { label: 'Net Score %', data: snap.sectionPerformance.map((s) => s.scorePct), backgroundColor: '#93C5FD' }
        ]
      },
      options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true, max: 100 } } }
    });
  }

  const donutCanvas = containerEl.querySelector('#chart-syllabus-donut');
  if (donutCanvas && snap.syllabusSummary.total > 0) {
    const c = snap.syllabusSummary.counts;
    mountChart('syllabusDonut', donutCanvas, {
      type: 'doughnut',
      data: {
        labels: ['Mastered', 'Completed', 'In Progress', 'Needs Revision', 'Not Started'],
        datasets: [{
          data: [c['Mastered'] || 0, c['Completed'] || 0, c['In Progress'] || 0, c['Needs Revision'] || 0, c['Not Started'] || 0],
          backgroundColor: ['#15803D', '#2563EB', '#60A5FA', '#D97706', '#CBD5E1']
        }]
      },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } } }
    });
  }

  const studyCanvas = containerEl.querySelector('#chart-study-14d');
  if (studyCanvas) {
    mountChart('study14d', studyCanvas, {
      type: 'bar',
      data: {
        labels: snap.study14.labels,
        datasets: [{ label: 'Study Minutes', data: snap.study14.minutes, backgroundColor: '#1E3A8A', borderRadius: 4 }]
      },
      options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true } } }
    });
  }
}
