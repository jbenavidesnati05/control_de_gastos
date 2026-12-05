let _chartEvolucion  = null;
let _chartRanking    = null;
let _chartGastosTC   = null;
let _chartPagos      = null;
let _chartInteresesCR = null;

// ── Vista toggle ─────────────────────────────────────────────────────────────

function mostrarVista(vista) {
  const esAnalisis = vista === 'analisis';
  document.getElementById('vista-tabla').classList.toggle('hidden', esAnalisis);
  document.getElementById('vista-analisis').classList.toggle('hidden', !esAnalisis);
  document.getElementById('tab-tabla').classList.toggle('tab-activo', !esAnalisis);
  document.getElementById('tab-analisis').classList.toggle('tab-activo', esAnalisis);
  if (esAnalisis) renderAnalisis();
}

function initAnalisis() {
  document.getElementById('tab-tabla').addEventListener('click',   () => mostrarVista('tabla'));
  document.getElementById('tab-analisis').addEventListener('click', () => mostrarVista('analisis'));
  document.querySelectorAll('.sub-tab').forEach(btn =>
    btn.addEventListener('click', () => mostrarSubTab(btn.dataset.subtab)));
  mostrarSubTab(_leerSubTab(), false);
}

// ── Sub-pestañas de Análisis ────────────────────────────────────────────────
// Solo se dibuja la sub-pestaña visible (Chart.js no puede medir un canvas oculto).

const SUBTABS        = ['resumen', 'tarjetas', 'creditos', 'pagos'];
const SUBTAB_STORAGE = 'cg_subtab_analisis';
let   _subTab        = 'resumen';

function _leerSubTab() {
  try {
    const v = localStorage.getItem(SUBTAB_STORAGE);
    return SUBTABS.includes(v) ? v : 'resumen';
  } catch { return 'resumen'; }
}

function mostrarSubTab(nombre, renderizar = true) {
  _subTab = SUBTABS.includes(nombre) ? nombre : 'resumen';
  try { localStorage.setItem(SUBTAB_STORAGE, _subTab); } catch { /* sin storage */ }
  document.querySelectorAll('.sub-tab').forEach(b =>
    b.classList.toggle('sub-tab-activo', b.dataset.subtab === _subTab));
  document.querySelectorAll('.sub-panel').forEach(p =>
    p.classList.toggle('hidden', p.dataset.panel !== _subTab));
  if (renderizar) renderAnalisis();
}

// Muestra un mensaje en lugar de la gráfica (sin perder el contenedor)
function _chartVacio(id, html) {
  const wrap = document.querySelector(`[data-chart="${id}"]`);
  if (wrap) wrap.innerHTML = html;
}

// Devuelve el contexto 2D, recreando el canvas si antes se mostró un mensaje vacío
function _ctx(id) {
  const wrap = document.querySelector(`[data-chart="${id}"]`);
  if (!document.getElementById(id)) wrap.innerHTML = `<canvas id="${id}"></canvas>`;
  return document.getElementById(id).getContext('2d');
}

// ── Datos calculados ─────────────────────────────────────────────────────────

// Solo períodos cerrados (historial real — excluye el período activo en edición)
function getDatosPeriodos() {
  return state.periodos
    .map((p, idx) => ({ p, idx }))
    .filter(({ p }) => p.cerrado)
    .map(({ p, idx }) => ({
      fecha:     p.fecha,
      esInicial: p.esInicial,
      totalTC:   sumaTotal(idx, 'TC', 'saldo'),
      totalCR:   sumaTotal(idx, 'CR', 'saldo'),
      totalOD:   sumaTotal(idx, 'OD', 'saldo'),
      get total() { return this.totalTC + this.totalCR + this.totalOD; },
      saldos: state.tarjetas.reduce((acc, t) => {
        acc[t.id] = getSaldo(idx, t.id);
        return acc;
      }, {}),
      _idx: idx
    }));
}

// Paleta categórica de Power BI (tema por defecto) para diferenciar cuentas
// individuales en las gráficas mensuales — tonos distintos entre sí para que
// cada cuenta se distinga de un vistazo, no una variación del mismo color.
const PALETA_CUENTAS = ['#118DFF', '#12239E', '#E66C37', '#6B007B', '#E044A7', '#744EC2', '#D9B300', '#D64550', '#01B8AA', '#374649'];
const colorCuenta = idx => PALETA_CUENTAS[idx % PALETA_CUENTAS.length];

function _nombreMes(anio, mesIndex) {
  const txt = new Date(anio, mesIndex, 1).toLocaleDateString('es-CO', { month: 'short', year: 'numeric' });
  return txt.charAt(0).toUpperCase() + txt.slice(1);
}

// Agrupa getGastos (Deuda Actual − Saldo anterior) de cada cuenta del tipo dado por
// mes calendario. Solo períodos cerrados y no iniciales — si hubo más de un cierre
// en el mismo mes, se suman. Cuentas sin ningún movimiento se excluyen del resultado.
// Quedan ordenadas de mayor a menor total para comparar cuál pesa más.
// - TC: compras nuevas + intereses.
// - CR: solo intereses (un crédito no tiene compras nuevas). Usar getInteresCR.
function getGastosMensualesPorTarjeta(tipo = 'TC', valorFn = getGastos) {
  const cuentas = state.tarjetas.filter(t => t.tipo === tipo);
  const buckets = new Map(); // "YYYY-MM" -> { anio, mes, valores: { tarjetaId: monto } }

  state.periodos.forEach((p, idx) => {
    if (!p.cerrado || p.esInicial) return;
    const [, mm, yyyy] = p.fecha.split('/').map(Number);
    const clave = `${yyyy}-${String(mm).padStart(2, '0')}`;
    if (!buckets.has(clave)) buckets.set(clave, { anio: yyyy, mes: mm - 1, valores: {} });
    const valores = buckets.get(clave).valores;
    cuentas.forEach(t => { valores[t.id] = (valores[t.id] || 0) + valorFn(idx, t.id); });
  });

  const claves = [...buckets.keys()].sort();
  const labels = claves.map(k => _nombreMes(buckets.get(k).anio, buckets.get(k).mes));

  const datasets = cuentas
    .map(t => ({
      nombre: t.nombre,
      data:   claves.map(k => buckets.get(k).valores[t.id] || 0),
    }))
    .filter(ds => ds.data.some(v => v !== 0))
    .sort((a, b) => (b.data.reduce((s, v) => s + v, 0)) - (a.data.reduce((s, v) => s + v, 0)))
    .map((ds, i) => ({
      label: ds.nombre,
      data: ds.data,
      backgroundColor: colorCuenta(i),
      borderRadius: 4,
    }));

  return { labels, datasets };
}

// Agrupa los pagos (campo "pagos", ingresado directamente por el usuario) de TODAS las
// cuentas por mes calendario y tipo (TC/CR/OD) — a diferencia de gastos/interés, un pago
// es un valor real que ya se entregó, sin ambigüedad sobre qué representa.
function getPagosMensuales() {
  const buckets = new Map(); // "YYYY-MM" -> { anio, mes, TC, CR, OD }

  state.periodos.forEach((p, idx) => {
    if (!p.cerrado || p.esInicial) return;
    const [, mm, yyyy] = p.fecha.split('/').map(Number);
    const clave = `${yyyy}-${String(mm).padStart(2, '0')}`;
    if (!buckets.has(clave)) buckets.set(clave, { anio: yyyy, mes: mm - 1, TC: 0, CR: 0, OD: 0 });
    const bucket = buckets.get(clave);
    state.tarjetas.forEach(t => { bucket[t.tipo] += getPagos(idx, t.id); });
  });

  const claves = [...buckets.keys()].sort();
  const labels = claves.map(k => _nombreMes(buckets.get(k).anio, buckets.get(k).mes));
  const tc = claves.map(k => buckets.get(k).TC);
  const cr = claves.map(k => buckets.get(k).CR);
  const od = claves.map(k => buckets.get(k).OD);
  const total = tc.map((v, i) => v + cr[i] + od[i]);

  return { labels, tc, cr, od, total };
}

// Intereses de créditos por mes (por crédito) + lo pagado a créditos en esos mismos
// meses, para separar cuánto del pago se fue a intereses y cuánto abonó a capital.
// Incluye créditos ocultos: los intereses que se pagaron en el pasado son reales.
// Interés de un crédito en un período = Deuda Actual − Saldo anterior, EXCEPTO cuando
// el saldo anterior es 0: ahí el crédito apenas se registra (o se volvió a desembolsar)
// y ese aumento es el monto del crédito, no interés. El interés cuenta desde el siguiente.
// Nunca es negativo: si la deuda bajó frente al saldo anterior (abono extra o ajuste del
// banco), ese período aporta 0 de interés. Luego se suma por mes calendario.
function getInteresCR(idx, tId) {
  if (idx === 0 || getSaldo(idx - 1, tId) === 0) return 0;
  return Math.max(0, getGastos(idx, tId));
}

function getInteresesMensualesCR() {
  const { labels, datasets } = getGastosMensualesPorTarjeta('CR', getInteresCR);
  const pagos       = getPagosMensuales();
  const pagosPorMes = new Map(pagos.labels.map((l, i) => [l, pagos.cr[i]]));
  const intereses   = labels.map((_, i) => datasets.reduce((sum, ds) => sum + ds.data[i], 0));
  const pagado      = labels.map(l => pagosPorMes.get(l) || 0);
  const capital     = pagado.map((p, i) => p - intereses[i]);
  return { labels, datasets, intereses, pagado, capital };
}

// ── Render principal ─────────────────────────────────────────────────────────

function renderAnalisis() {
  if (!state || !state.periodos || state.periodos.length === 0) return;

  const cerrados = getDatosPeriodos();

  if (cerrados.length === 0) {
    document.getElementById('analisis-cards').innerHTML =
      '<p class="analisis-empty">Aún no hay períodos cerrados. Cierra al menos un período para ver el análisis.</p>';
    _chartVacio('chart-evolucion', '<p class="chart-empty">Sin historial disponible.</p>');
    _chartVacio('chart-ranking', '<p class="chart-empty">Sin historial disponible.</p>');
    _chartVacio('chart-gastos-tc', '<p class="chart-empty">Sin historial disponible.</p>');
    _chartVacio('chart-pagos', '<p class="chart-empty">Sin historial disponible.</p>');
    _chartVacio('chart-intereses-cr', '<p class="chart-empty">Sin historial disponible.</p>');
    document.getElementById('tabla-intereses-cr').innerHTML = '';
    document.getElementById('tabla-plan-cr').innerHTML = '';
    document.getElementById('plan-cr-nota').textContent = '';
    document.getElementById('tabla-gastos-tc').innerHTML = '';
    document.getElementById('tabla-pagos').innerHTML = '';
    document.getElementById('tabla-variacion').innerHTML = '';
    return;
  }

  // Solo la sub-pestaña visible
  if (_subTab === 'resumen') {
    renderResumenCards();
    renderChartEvolucion();
    renderChartRanking();
    renderTablaVariacion();
  } else if (_subTab === 'tarjetas') {
    renderChartGastosTC();
    renderTablaGastosTC();
  } else if (_subTab === 'creditos') {
    renderTablaPlanCR();
    renderChartInteresesCR();
    renderTablaInteresesCR();
  } else if (_subTab === 'pagos') {
    renderChartPagos();
    renderTablaPagos();
  }
}

// ── Tarjetas de resumen ───────────────────────────────────────────────────────

function mkCard(acento, label, valor, varMonto, varPct) {
  const sinComparacion = varMonto === null;
  const subeClass = varMonto > 0 ? 'rc-up' : varMonto < 0 ? 'rc-down' : '';
  const icono     = varMonto > 0 ? '↑' : varMonto < 0 ? '↓' : '→';
  const subTexto  = sinComparacion
    ? 'Primer registro'
    : `${icono} ${formatCOP(Math.abs(varMonto))}${varPct !== null ? ' (' + Math.abs(varPct) + '%)' : ''} vs anterior`;

  return `
    <div class="resumen-card rc-acento-${acento}">
      <div class="rc-acento-bar"></div>
      <div class="rc-label">${label}</div>
      <div class="rc-valor">${formatCOP(valor)}</div>
      <div class="rc-sub ${sinComparacion ? '' : subeClass}">${subTexto}</div>
    </div>`;
}

function renderResumenCards() {
  const datos  = getDatosPeriodos();
  const ultimo = datos[datos.length - 1];
  const previo = datos.length > 1 ? datos[datos.length - 2] : null;

  function varInfo(actual, anterior) {
    if (anterior === null) return { monto: null, pct: null };
    const monto = actual - anterior;
    const pct   = anterior !== 0 ? +((monto / anterior) * 100).toFixed(1) : null;
    return { monto, pct };
  }

  const vTC   = varInfo(ultimo.totalTC,   previo?.totalTC   ?? null);
  const vCR   = varInfo(ultimo.totalCR,   previo?.totalCR   ?? null);
  const vOD   = varInfo(ultimo.totalOD,   previo?.totalOD   ?? null);
  const vTot  = varInfo(ultimo.total,     previo?.total     ?? null);

  document.getElementById('analisis-cards').innerHTML =
    mkCard('tc',  'Tarjetas de Crédito (TC)', ultimo.totalTC,  vTC.monto,  vTC.pct)  +
    mkCard('cr',  'Créditos (CR)',             ultimo.totalCR,  vCR.monto,  vCR.pct)  +
    mkCard('od',  'Otras Deudas (OD)',         ultimo.totalOD,  vOD.monto,  vOD.pct)  +
    mkCard('gen', 'Total General',             ultimo.total,    vTot.monto, vTot.pct) +
    mkCardCarga() +
    mkCardFlujo();
}

// Pagos a deudas del último mes COMPLETO (se excluye el mes en curso)
function _pagosUltimoMesCompleto() {
  const { labels, total } = getPagosMensuales();
  const d         = new Date();
  const mesActual = _nombreMes(d.getFullYear(), d.getMonth());
  let   i         = labels.length - 1;
  if (i >= 0 && labels[i] === mesActual) i--;
  return { pagado: i >= 0 ? total[i] : 0, mes: i >= 0 ? labels[i] : '' };
}

// Flujo del mes = ingreso − gastos fijos (equivalente mensual) − pagos a deudas.
// Los gastos fijos no se mezclan con las deudas: solo se restan del ingreso aquí.
function mkCardFlujo() {
  const ingreso = state.ingresoMensual || 0;
  if (!ingreso) return '';
  const fijos = totalGastosFijosMes();
  const { pagado, mes } = _pagosUltimoMesCompleto();
  const libre = ingreso - fijos - pagado;
  const pct   = v => Math.round((v / ingreso) * 100);
  const nivel = libre < 0 ? 'risk' : pct(libre) < 15 ? 'warn' : 'ok';

  return `
    <div class="resumen-card rc-acento-carga rc-carga-${nivel}">
      <div class="rc-acento-bar"></div>
      <div class="rc-label">Te queda libre${mes ? ' · ' + mes : ''}</div>
      <div class="rc-valor">${formatCOP(libre)}</div>
      <div class="rc-sub rc-flujo">
        ${fijos
          ? `Gastos fijos ${formatCOP(fijos)} (${pct(fijos)} %)`
          : 'Sin gastos fijos · agrégalos en ⚙ Mis Cuentas'}<br>
        Deudas ${formatCOP(pagado)} (${pct(pagado)} %)
      </div>
    </div>`;
}

// Carga de deuda = lo pagado a TODAS las deudas en el último mes cerrado ÷ ingreso.
// Semáforo: < 30% sano, 30–40% atención, > 40% riesgo.
function mkCardCarga() {
  const ingreso = state.ingresoMensual || 0;
  if (!ingreso) {
    return `
      <div class="resumen-card rc-acento-carga">
        <div class="rc-acento-bar"></div>
        <div class="rc-label">Carga de deuda</div>
        <div class="rc-valor rc-valor-sm">Sin ingreso</div>
        <div class="rc-sub">Configura tu ingreso en ⚙ Mis Cuentas</div>
      </div>`;
  }

  // Último mes COMPLETO: se excluye el mes en curso (todavía no tiene todos sus pagos)
  const { pagado, mes } = _pagosUltimoMesCompleto();
  const pct    = (pagado / ingreso) * 100;
  const nivel  = pct < 30 ? 'ok' : pct <= 40 ? 'warn' : 'risk';
  const icono  = { ok: '🟢', warn: '🟡', risk: '🔴' }[nivel];

  return `
    <div class="resumen-card rc-acento-carga rc-carga-${nivel}">
      <div class="rc-acento-bar"></div>
      <div class="rc-label">Carga de deuda${mes ? ' · ' + mes : ''}</div>
      <div class="rc-valor">${pct.toFixed(0)}% ${icono}</div>
      <div class="rc-sub">${formatCOP(pagado)} de ${formatCOP(ingreso)}</div>
    </div>`;
}

// ── Chart: evolución por período ─────────────────────────────────────────────

function renderChartEvolucion() {
  const datos  = getDatosPeriodos();
  const labels = datos.map(d => d.fecha);

  if (_chartEvolucion) { _chartEvolucion.destroy(); _chartEvolucion = null; }

  const ctx = _ctx('chart-evolucion');
  _chartEvolucion = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: 'TC',
          data: datos.map(d => d.totalTC),
          borderColor: '#118DFF',
          backgroundColor: 'rgba(17,141,255,0.12)',
          tension: 0.35,
          fill: true,
          pointRadius: 4,
        },
        {
          label: 'CR',
          data: datos.map(d => d.totalCR),
          borderColor: '#E66C37',
          backgroundColor: 'rgba(230,108,55,0.12)',
          tension: 0.35,
          fill: true,
          pointRadius: 4,
        },
        {
          label: 'OD',
          data: datos.map(d => d.totalOD),
          borderColor: '#744EC2',
          backgroundColor: 'rgba(116,78,194,0.12)',
          tension: 0.35,
          fill: true,
          pointRadius: 4,
        },
        {
          label: 'Total',
          data: datos.map(d => d.total),
          borderColor: '#12239E',
          backgroundColor: 'rgba(18,35,158,0.06)',
          borderWidth: 2.5,
          tension: 0.35,
          fill: false,
          pointRadius: 5,
        },
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          position: 'bottom',
          labels: { font: { size: 11 }, padding: 16 }
        },
        tooltip: {
          callbacks: {
            label: ctx => ` ${ctx.dataset.label}: ${formatCOP(ctx.parsed.y)}`
          }
        }
      },
      scales: {
        y: {
          ticks: {
            callback: v => {
              if (v >= 1_000_000) return '$' + (v / 1_000_000).toFixed(1) + 'M';
              if (v >= 1_000)     return '$' + (v / 1_000).toFixed(0) + 'K';
              return '$' + v;
            }
          }
        }
      }
    }
  });
}

// ── Chart: ranking de deuda actual ───────────────────────────────────────────

function renderChartRanking() {
  const lastIdx = state.periodos.length - 1;
  const datos   = tarjetasVisibles()
    .map(t => ({ nombre: t.nombre, tipo: t.tipo, saldo: getSaldo(lastIdx, t.id) }))
    .filter(d => d.saldo > 0)
    .sort((a, b) => b.saldo - a.saldo);

  if (_chartRanking) { _chartRanking.destroy(); _chartRanking = null; }

  if (datos.length === 0) {
    _chartVacio('chart-ranking', '<p class="chart-empty">Sin deudas registradas en el período actual.</p>');
    return;
  }

  const colorMap = { TC: '#118DFF', CR: '#E66C37', OD: '#744EC2' };

  const ctx = _ctx('chart-ranking');
  _chartRanking = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: datos.map(d => d.nombre),
      datasets: [{
        label: 'Saldo actual',
        data: datos.map(d => d.saldo),
        backgroundColor: datos.map(d => colorMap[d.tipo] || '#718096'),
        borderRadius: 5,
      }]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: ctx => ` ${formatCOP(ctx.parsed.x)}`
          }
        }
      },
      scales: {
        x: {
          ticks: {
            callback: v => {
              if (v >= 1_000_000) return '$' + (v / 1_000_000).toFixed(1) + 'M';
              if (v >= 1_000)     return '$' + (v / 1_000).toFixed(0) + 'K';
              return '$' + v;
            }
          }
        }
      }
    }
  });
}

// ── Chart: gastos TC mensuales, apilado por tarjeta + línea de Total ──────────
// Un mes en el eje X, barras apiladas por tarjeta (ordenadas de mayor a menor
// gasto total) y una línea roja con el total del mes — igual estilo que Pagos.
function renderChartGastosTC() {
  const { labels, datasets } = getGastosMensualesPorTarjeta();
  if (_chartGastosTC) { _chartGastosTC.destroy(); _chartGastosTC = null; }

  if (datasets.length === 0) {
    _chartVacio('chart-gastos-tc', '<p class="chart-empty">Aún no hay meses con movimientos para graficar.</p>');
    return;
  }

  const total = labels.map((_, i) => datasets.reduce((sum, ds) => sum + ds.data[i], 0));

  const ctx = _ctx('chart-gastos-tc');
  _chartGastosTC = new Chart(ctx, {
    data: {
      labels,
      datasets: [
        ...datasets.map(ds => ({ ...ds, type: 'bar', stack: 'gastos' })),
        {
          type: 'line',
          label: 'Total',
          data: total,
          borderColor: '#1A202C',
          backgroundColor: 'rgba(26,32,44,0.06)',
          borderWidth: 2.5,
          tension: 0.35,
          fill: false,
          pointRadius: 5,
        },
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          position: 'bottom',
          labels: { font: { size: 11 }, padding: 12, boxWidth: 12 }
        },
        tooltip: {
          callbacks: {
            label: ctx => ` ${ctx.dataset.label}: ${formatCOP(ctx.parsed.y)}`
          }
        }
      },
      scales: {
        x: { stacked: true },
        y: {
          stacked: true,
          ticks: {
            callback: v => {
              if (v >= 1_000_000) return '$' + (v / 1_000_000).toFixed(1) + 'M';
              if (v >= 1_000)     return '$' + (v / 1_000).toFixed(0) + 'K';
              return '$' + v;
            }
          }
        }
      }
    }
  });
}

// Tabla auxiliar tarjeta × mes con columna Total (por tarjeta) y fila Total mes
// (todas las tarjetas sumadas) — más precisa que la gráfica para comparar montos
// parecidos. Las filas ya vienen ordenadas de mayor a menor gasto total.
function renderTablaGastosTC() {
  const tabla = document.getElementById('tabla-gastos-tc');
  if (!tabla) return;

  const { labels, datasets } = getGastosMensualesPorTarjeta();

  if (datasets.length === 0) {
    tabla.innerHTML = '';
    return;
  }

  const totalesMes = labels.map((_, i) => datasets.reduce((sum, ds) => sum + ds.data[i], 0));
  const granTotal   = totalesMes.reduce((a, b) => a + b, 0);

  tabla.innerHTML = `
    <thead>
      <tr>
        <th>Tarjeta</th>
        ${labels.map(l => `<th class="td-r">${l}</th>`).join('')}
        <th class="td-r">Total</th>
      </tr>
    </thead>
    <tbody>
      ${datasets.map(ds => `
        <tr>
          <td class="fw">${ds.label}</td>
          ${ds.data.map(v => `<td class="td-r">${v ? formatCOP(v) : '—'}</td>`).join('')}
          <td class="td-r fw">${formatCOP(ds.data.reduce((a, b) => a + b, 0))}</td>
        </tr>`).join('')}
    </tbody>
    <tfoot>
      <tr class="tr-total">
        <td>Total mes</td>
        ${totalesMes.map(v => `<td class="td-r">${formatCOP(v)}</td>`).join('')}
        <td class="td-r">${formatCOP(granTotal)}</td>
      </tr>
    </tfoot>`;
}

// ── Chart: pagos mensuales, todos los componentes (TC + CR + OD) ──────────────
// Cuánto de tu dinero sale cada mes hacia deudas, con el desglose por tipo y
// una línea de total. A diferencia de gastos/interés, "pagos" es un valor que
// tú ingresas directamente — no hay ambigüedad sobre qué representa.
function renderChartPagos() {
  const { labels, tc, cr, od, total } = getPagosMensuales();
  if (_chartPagos) { _chartPagos.destroy(); _chartPagos = null; }

  if (labels.length === 0) {
    _chartVacio('chart-pagos', '<p class="chart-empty">Aún no hay meses con pagos registrados.</p>');
    return;
  }

  const ctx = _ctx('chart-pagos');
  _chartPagos = new Chart(ctx, {
    data: {
      labels,
      datasets: [
        { type: 'bar', label: 'TC', data: tc, backgroundColor: '#118DFF', stack: 'pagos', borderRadius: 3 },
        { type: 'bar', label: 'CR', data: cr, backgroundColor: '#E66C37', stack: 'pagos', borderRadius: 3 },
        { type: 'bar', label: 'OD', data: od, backgroundColor: '#744EC2', stack: 'pagos', borderRadius: 3 },
        {
          type: 'line',
          label: 'Total',
          data: total,
          borderColor: '#12239E',
          backgroundColor: 'rgba(18,35,158,0.06)',
          borderWidth: 2.5,
          tension: 0.35,
          fill: false,
          pointRadius: 5,
        },
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          position: 'bottom',
          labels: { font: { size: 11 }, padding: 16 }
        },
        tooltip: {
          callbacks: {
            label: ctx => ` ${ctx.dataset.label}: ${formatCOP(ctx.parsed.y)}`
          }
        }
      },
      scales: {
        x: { stacked: true },
        y: {
          stacked: true,
          ticks: {
            callback: v => {
              if (v >= 1_000_000) return '$' + (v / 1_000_000).toFixed(1) + 'M';
              if (v >= 1_000)     return '$' + (v / 1_000).toFixed(0) + 'K';
              return '$' + v;
            }
          }
        }
      }
    }
  });
}

// Tabla auxiliar tipo × mes (TC/CR/OD) con columna Total (por tipo) y fila
// Total mes (los tres tipos sumados) — el mismo valor que la línea roja del chart.
function renderTablaPagos() {
  const tabla = document.getElementById('tabla-pagos');
  if (!tabla) return;

  const { labels, tc, cr, od, total } = getPagosMensuales();

  if (labels.length === 0) {
    tabla.innerHTML = '';
    return;
  }

  const filas = [
    { nombre: 'TC', valores: tc },
    { nombre: 'CR', valores: cr },
    { nombre: 'OD', valores: od },
  ].filter(f => f.valores.some(v => v !== 0));

  const granTotal = total.reduce((a, b) => a + b, 0);

  tabla.innerHTML = `
    <thead>
      <tr>
        <th>Tipo</th>
        ${labels.map(l => `<th class="td-r">${l}</th>`).join('')}
        <th class="td-r">Total</th>
      </tr>
    </thead>
    <tbody>
      ${filas.map(f => `
        <tr>
          <td class="fw">${f.nombre}</td>
          ${f.valores.map(v => `<td class="td-r">${v ? formatCOP(v) : '—'}</td>`).join('')}
          <td class="td-r fw">${formatCOP(f.valores.reduce((a, b) => a + b, 0))}</td>
        </tr>`).join('')}
    </tbody>
    <tfoot>
      <tr class="tr-total">
        <td>Total mes</td>
        ${total.map(v => `<td class="td-r">${formatCOP(v)}</td>`).join('')}
        <td class="td-r">${formatCOP(granTotal)}</td>
      </tr>
    </tfoot>`;
}

// ── Chart: intereses mensuales de créditos (CR) ──────────────────────────────
// Barras apiladas por crédito + línea con el total de intereses del mes.
function renderChartInteresesCR() {
  const { labels, datasets, intereses } = getInteresesMensualesCR();
  if (_chartInteresesCR) { _chartInteresesCR.destroy(); _chartInteresesCR = null; }

  if (datasets.length === 0) {
    _chartVacio('chart-intereses-cr', '<p class="chart-empty">Aún no hay meses con intereses de créditos registrados.</p>');
    return;
  }

  const ctx = _ctx('chart-intereses-cr');
  _chartInteresesCR = new Chart(ctx, {
    data: {
      labels,
      datasets: [
        ...datasets.map(ds => ({ ...ds, type: 'bar', stack: 'intereses' })),
        {
          type: 'line',
          label: 'Total intereses',
          data: intereses,
          borderColor: '#1A202C',
          backgroundColor: 'rgba(26,32,44,0.06)',
          borderWidth: 2.5,
          tension: 0.35,
          fill: false,
          pointRadius: 5,
        },
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          position: 'bottom',
          labels: { font: { size: 11 }, padding: 12, boxWidth: 12 }
        },
        tooltip: {
          callbacks: {
            label: ctx => ` ${ctx.dataset.label}: ${formatCOP(ctx.parsed.y)}`
          }
        }
      },
      scales: {
        x: { stacked: true },
        y: {
          stacked: true,
          ticks: {
            callback: v => {
              if (v >= 1_000_000) return '$' + (v / 1_000_000).toFixed(1) + 'M';
              if (v >= 1_000)     return '$' + (v / 1_000).toFixed(0) + 'K';
              return '$' + v;
            }
          }
        }
      }
    }
  });
}

// Tabla crédito × mes con los intereses de cada crédito y, al pie, el desglose
// del pago a créditos: Pagado / Intereses / Abono a capital / % a intereses.
function renderTablaInteresesCR() {
  const tabla = document.getElementById('tabla-intereses-cr');
  if (!tabla) return;

  const { labels, datasets, intereses, pagado, capital } = getInteresesMensualesCR();

  if (datasets.length === 0) {
    tabla.innerHTML = '';
    return;
  }

  const suma = arr => arr.reduce((a, b) => a + b, 0);
  const pct  = (i, p) => p > 0 ? ((i / p) * 100).toFixed(1) + '%' : '—';
  const totIntereses = suma(intereses);
  const totPagado    = suma(pagado);

  tabla.innerHTML = `
    <thead>
      <tr>
        <th>Crédito</th>
        ${labels.map(l => `<th class="td-r">${l}</th>`).join('')}
        <th class="td-r">Total</th>
      </tr>
    </thead>
    <tbody>
      ${datasets.map(ds => `
        <tr>
          <td class="fw">${ds.label}</td>
          ${ds.data.map(v => `<td class="td-r">${v ? formatCOP(v) : '—'}</td>`).join('')}
          <td class="td-r fw">${formatCOP(suma(ds.data))}</td>
        </tr>`).join('')}
    </tbody>
    <tfoot>
      <tr class="tr-total">
        <td>Total intereses</td>
        ${intereses.map(v => `<td class="td-r">${formatCOP(v)}</td>`).join('')}
        <td class="td-r">${formatCOP(totIntereses)}</td>
      </tr>
      <tr class="tr-desglose">
        <td>Pagado a créditos</td>
        ${pagado.map(v => `<td class="td-r">${formatCOP(v)}</td>`).join('')}
        <td class="td-r">${formatCOP(totPagado)}</td>
      </tr>
      <tr class="tr-desglose">
        <td>Abono a capital</td>
        ${capital.map(v => `<td class="td-r">${formatCOP(v)}</td>`).join('')}
        <td class="td-r">${formatCOP(totPagado - totIntereses)}</td>
      </tr>
      <tr class="tr-desglose">
        <td>% del pago a intereses</td>
        ${intereses.map((v, i) => `<td class="td-r">${pct(v, pagado[i])}</td>`).join('')}
        <td class="td-r">${pct(totIntereses, totPagado)}</td>
      </tr>
    </tfoot>`;
}

// ── Plan de créditos: tasa real + fecha estimada de pago ─────────────────────

// Claves "YYYY-MM" de un período
function _claveMes(p) {
  const [, mm, yyyy] = p.fecha.split('/').map(Number);
  return { clave: `${yyyy}-${String(mm).padStart(2, '0')}`, anio: yyyy, mes: mm - 1 };
}

// Por crédito, agrupa por mes: interés del mes (getInteresCR sumado), saldo con el que
// arrancó el mes (saldo del período anterior al primero del mes) y pagos del mes.
// Se agrupa por mes porque puede haber varios cierres en el mismo mes.
function _mesesCredito(tId) {
  const meses = new Map();
  state.periodos.forEach((p, idx) => {
    if (!p.cerrado || p.esInicial) return;
    const { clave } = _claveMes(p);
    if (!meses.has(clave)) meses.set(clave, { clave, saldoBase: idx > 0 ? getSaldo(idx - 1, tId) : 0, interes: 0, pagos: 0 });
    const m = meses.get(clave);
    m.interes += getInteresCR(idx, tId);
    m.pagos   += getPagos(idx, tId);
  });
  return [...meses.values()].sort((a, b) => a.clave.localeCompare(b.clave));
}

// Simula mes a mes: saldo + interés − cuota, hasta llegar a 0 (máx. 50 años).
function _simularPago(saldo, tasa, cuota) {
  let meses = 0, intereses = 0;
  while (saldo > 0 && meses < 600) {
    const interes = saldo * tasa;
    if (cuota <= interes) return { noBaja: true };
    intereses += Math.min(interes, saldo + interes);
    saldo      = saldo + interes - cuota;
    meses++;
  }
  return { meses, intereses };
}

function getPlanCreditos() {
  const cerrados = state.periodos.map((p, idx) => ({ p, idx })).filter(({ p }) => p.cerrado);
  if (cerrados.length === 0) return [];
  const ultimo = cerrados[cerrados.length - 1];
  const base   = _claveMes(ultimo.p);

  return tarjetasVisibles()
    .filter(t => t.tipo === 'CR')
    .map(t => {
      const saldo = getSaldo(ultimo.idx, t.id);
      if (saldo <= 0) return null;

      const meses = _mesesCredito(t.id);

      // Tasa mensual: promedio de los últimos 3 meses con interés registrado
      const conInteres = meses.filter(m => m.interes > 0 && m.saldoBase > 0).slice(-3);
      const tasaHist = conInteres.length
        ? conInteres.reduce((s, m) => s + m.interes / m.saldoBase, 0) / conInteres.length
        : null;
      // La tasa pactada (Mis Cuentas) tiene prioridad sobre la estimada con el historial
      const tasa       = t.tasa ? tasaMensual(t) : tasaHist;
      const tasaFuente = t.tasa ? 'pactada' : (tasaHist !== null ? 'historial' : null);

      // Cuota: la configurada en Mis Cuentas, si no el promedio pagado (últimos 3 meses con pago)
      const conPago     = meses.filter(m => m.pagos > 0).slice(-3);
      const cuotaPromed = conPago.length ? conPago.reduce((s, m) => s + m.pagos, 0) / conPago.length : 0;
      // Con débito automático la cuota se lleva a su equivalente mensual
      const factorMes   = tieneDebito(t) ? DEBITO_POR_MES[t.debito.frecuencia] : 1;
      const cuota       = t.valorCuota ? t.valorCuota * factorMes : cuotaPromed;
      const cuotaFuente = t.valorCuota ? 'config' : (cuotaPromed ? 'promedio' : null);
      const cuotasRestantes = (tieneDebito(t) && t.numCuotas)
        ? Math.max(0, t.numCuotas - fechasDebito(t, null, _hoyDate()).length)
        : null;

      let sim = null;
      if (cuota > 0) sim = _simularPago(saldo, tasa || 0, cuota);

      let fin = null;
      if (sim && !sim.noBaja) fin = new Date(base.anio, base.mes + sim.meses, 1);

      return {
        nombre: t.nombre, saldo, tasa,
        tasaEA: tasa !== null ? Math.pow(1 + tasa, 12) - 1 : null,
        cuota, cuotaFuente, sim, fin, tasaFuente, cuotasRestantes,
      };
    })
    .filter(Boolean)
    .sort((a, b) => (b.tasa ?? -1) - (a.tasa ?? -1));
}

function renderTablaPlanCR() {
  const tabla = document.getElementById('tabla-plan-cr');
  const nota  = document.getElementById('plan-cr-nota');
  if (!tabla) return;

  const plan = getPlanCreditos();
  if (plan.length === 0) {
    tabla.innerHTML = '<tbody><tr><td class="chart-empty">No tienes créditos activos con saldo.</td></tr></tbody>';
    nota.textContent = '';
    return;
  }

  const pct      = v => v === null ? '—' : (v * 100).toFixed(1).replace('.', ',') + '%';
  const mesTxt   = d => _nombreMes(d.getFullYear(), d.getMonth());
  const masCara  = plan.find(c => c.tasa !== null);

  const filas = plan.map(c => {
    let terminas, porPagar;
    if (!c.cuota)            { terminas = '<span class="plan-aviso">Sin cuota</span>'; porPagar = '—'; }
    else if (c.sim.noBaja)   { terminas = '<span class="plan-alerta">⚠ No baja con esta cuota</span>'; porPagar = '—'; }
    else {
      terminas = `${mesTxt(c.fin)} <span class="plan-meses">(${c.sim.meses} m${c.cuotasRestantes !== null ? ` · ${c.cuotasRestantes} cuotas` : ''})</span>`;
      porPagar = c.tasa === null ? '—' : formatCOP(Math.round(c.sim.intereses));
    }
    const fuente = c.cuotaFuente === 'promedio' ? ' <span class="plan-meses" title="Promedio pagado — configura la cuota en Mis Cuentas">*</span>' : '';
    return `
      <tr>
        <td class="fw">${c.nombre}${c === masCara ? ' <span class="plan-badge" title="Tasa más alta: conviene abonar extra aquí primero">🔥 Más cara</span>' : ''}</td>
        <td class="td-r">${formatCOP(c.saldo)}</td>
        <td class="td-r">${pct(c.tasa)}</td>
        <td class="td-r">${pct(c.tasaEA)}</td>
        <td class="td-r">${c.cuota ? formatCOP(Math.round(c.cuota)) + fuente : '—'}</td>
        <td class="td-r">${terminas}</td>
        <td class="td-r">${porPagar}</td>
      </tr>`;
  }).join('');

  // Pie: fecha en que quedas libre de créditos (el último en terminar) + intereses totales
  const proyectables = plan.filter(c => c.fin);
  const todosProyectan = proyectables.length === plan.length;
  const libre   = proyectables.length ? new Date(Math.max(...proyectables.map(c => c.fin.getTime()))) : null;
  const totInt  = proyectables.reduce((s, c) => s + (c.tasa !== null ? c.sim.intereses : 0), 0);
  const totSaldo = plan.reduce((s, c) => s + c.saldo, 0);

  tabla.innerHTML = `
    <thead>
      <tr>
        <th>Crédito</th>
        <th class="td-r">Saldo actual</th>
        <th class="td-r">Tasa mensual</th>
        <th class="td-r">Tasa EA</th>
        <th class="td-r">Cuota</th>
        <th class="td-r">Terminas en</th>
        <th class="td-r">Intereses por pagar</th>
      </tr>
    </thead>
    <tbody>${filas}</tbody>
    <tfoot>
      <tr class="tr-total">
        <td>Libre de créditos</td>
        <td class="td-r">${formatCOP(totSaldo)}</td>
        <td></td><td></td><td></td>
        <td class="td-r">${libre && todosProyectan ? mesTxt(libre) : '—'}</td>
        <td class="td-r">${formatCOP(Math.round(totInt))}</td>
      </tr>
    </tfoot>`;

  nota.textContent =
    'Tasa = promedio de los últimos 3 meses (interés ÷ saldo con que arrancó el mes). ' +
    'La fecha supone que sigues pagando la misma cuota. * = cuota estimada con tu promedio pagado.';
}

// ── Tabla de variación ───────────────────────────────────────────────────────

function renderTablaVariacion() {
  const cerrados = getDatosPeriodos();
  const lastIdx  = cerrados[cerrados.length - 1]._idx;
  const prevIdx  = cerrados.length > 1 ? cerrados[cerrados.length - 2]._idx : null;

  const filas = tarjetasVisibles().map(t => {
    const saldoActual = getSaldo(lastIdx, t.id);
    const saldoPrev   = prevIdx !== null ? getSaldo(prevIdx, t.id) : null;
    const variacion   = saldoPrev !== null ? saldoActual - saldoPrev : null;
    const pct         = (saldoPrev !== null && saldoPrev !== 0)
      ? ((variacion / saldoPrev) * 100).toFixed(1)
      : null;
    const esNueva     = saldoPrev === 0 && saldoActual > 0;

    let icono = '→', clase = 'igual';
    if (esNueva)          { icono = '✦'; clase = 'nueva'; }
    else if (variacion > 0) { icono = '↑'; clase = 'subio'; }
    else if (variacion < 0) { icono = '↓'; clase = 'bajo'; }

    return `
      <tr>
        <td>
          <span class="badge-tipo badge-${t.tipo.toLowerCase()}">${t.tipo}</span>
          ${t.nombre}
        </td>
        <td class="td-r fw">${formatCOP(saldoActual)}</td>
        <td class="td-r">${saldoPrev !== null ? formatCOP(saldoPrev) : '—'}</td>
        <td class="td-r td-var ${clase}">
          <span class="var-icono">${icono}</span>
          ${variacion !== null ? formatCOP(Math.abs(variacion)) : '—'}
          ${pct !== null && !esNueva
            ? `<span class="var-pct">${pct > 0 ? '+' : ''}${pct}%</span>`
            : esNueva ? '<span class="var-pct">Nueva</span>' : ''
          }
        </td>
      </tr>`;
  });

  document.getElementById('tabla-variacion').innerHTML = `
    <thead>
      <tr>
        <th>Cuenta</th>
        <th class="td-r">Saldo actual</th>
        <th class="td-r">Saldo anterior</th>
        <th class="td-r">Variación</th>
      </tr>
    </thead>
    <tbody>${filas.join('')}</tbody>
  `;
}
