let state          = { tarjetas: [], periodos: [] };
let _uid           = null;
let _mostrarTodosP = false;

// ── Utilidades ───────────────────────────────────────────────────────────────

function hoy() {
  const d = new Date();
  return [d.getDate(), d.getMonth() + 1, d.getFullYear()]
    .map(n => String(n).padStart(2, '0')).join('/');
}

function formatCOP(v) {
  if (v === 0) return '$ -';
  return new Intl.NumberFormat('es-CO', {
    style:                 'currency',
    currency:              'COP',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(v);
}

function formatMiles(n) {
  if (!n) return '';
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

// Cuentas visibles en la tabla (las ocultas siguen sumando en los totales,
// solo dejan de mostrarse porque ya se pagaron o se cancelaron)
function tarjetasVisibles() {
  return state.tarjetas.filter(t => !t.oculta);
}

function fijarCelda(id, valor) {
  const el = document.getElementById(id);
  if (el) el.textContent = formatCOP(valor);
}

// ── Persistencia (Firestore) ──────────────────────────────────────────────────

let _guardadoTimer = null;

function mostrarIndicador(guardando) {
  const btn = document.getElementById('btn-guardado');
  if (!btn) return;
  btn.textContent = guardando ? '💾 Guardando...' : '✓ Guardado';
  btn.classList.toggle('guardando', guardando);
}

function guardar() {
  if (!_uid) return;
  mostrarIndicador(true);
  clearTimeout(_guardadoTimer);
  _syncPendiente = null;   // lo local manda: descarta una actualización remota en espera

  // Debounce: espera 600ms desde el último cambio antes de escribir
  _guardadoTimer = setTimeout(() => {
    _guardadoTimer = null;
    userDocRef(_uid).set(state)
      .then(() => mostrarIndicador(false))
      .catch(err => {
        // Antes el error se ocultaba y el indicador decía "Guardado": ahora se avisa
        console.error('Error al guardar:', err);
        const btn = document.getElementById('btn-guardado');
        if (btn) { btn.textContent = '⚠ Sin guardar'; btn.classList.remove('guardando'); }
        if (window.dlgAlert && !_errorGuardadoAvisado) {
          _errorGuardadoAvisado = true;
          dlgAlert('No se pudo guardar',
            `Tus últimos cambios no quedaron en la nube (${err.code || err.message}). Revisa tu conexión y vuelve a intentarlo.`,
            'danger').then(() => { _errorGuardadoAvisado = false; });
        }
      });
  }, 600);
}
let _errorGuardadoAvisado = false;

// ── Sincronización entre pestañas / dispositivos ─────────────────────────────
// Cada guardado reemplaza el documento completo. Si otra pestaña (o el celular)
// tenía datos viejos, al guardar borraba lo nuevo (ej: el ingreso). Escuchando
// los cambios de la nube, todas las pestañas abiertas se mantienen al día.
let _syncUnsub = null;

function iniciarSincronizacion() {
  if (_syncUnsub || !_uid) return;
  _syncUnsub = userDocRef(_uid).onSnapshot(doc => {
    if (!doc.exists || doc.metadata.hasPendingWrites) return;   // eco de lo propio
    if (_guardadoTimer) return;                                   // hay cambios locales por subir
    const remoto = doc.data();
    if (JSON.stringify(remoto) === JSON.stringify(state)) return;
    // No interrumpir mientras se edita
    const modalAbierto = !document.getElementById('modal-overlay').classList.contains('hidden');
    const editando     = document.activeElement && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
    if (modalAbierto || editando) { _syncPendiente = remoto; return; }
    aplicarEstadoRemoto(remoto);
  }, err => console.error('Error de sincronización:', err));
}

let _syncPendiente = null;

function aplicarEstadoRemoto(remoto) {
  _syncPendiente = null;
  state = remoto;
  [renderHeader, rerenderTabla,
   () => window.renderAnalisis && renderAnalisis(),
   () => window.actualizarNotificaciones && actualizarNotificaciones()]
    .forEach(fn => { try { fn(); } catch (e) { console.error(e); } });
}

// Aplica una actualización que llegó mientras se editaba (si no hay cambios locales)
function aplicarSyncPendiente() {
  if (_syncPendiente && !_guardadoTimer) aplicarEstadoRemoto(_syncPendiente);
}

async function cargar() {
  if (!_uid) return false;
  const doc = await userDocRef(_uid).get();
  if (!doc.exists) return false;
  state = doc.data();
  return true;
}

function iniciarNuevo() {
  const tarjetas = {};
  DEFAULT_TARJETAS.forEach(t => { tarjetas[t.id] = { saldoInicial: 0 }; });
  state = {
    tarjetas: DEFAULT_TARJETAS.map(t => ({ ...t })),
    periodos: [{
      id:        Date.now(),
      fecha:     hoy(),
      esInicial: true,
      cerrado:   false,
      tarjetas
    }]
  };
  guardar();
}

// ── Calculos ─────────────────────────────────────────────────────────────────

// ── Créditos con débito automático (descuento de nómina) ─────────────────────
// Un crédito (CR) puede tener: tasa (mensual o anual), número de cuotas pactadas,
// valor de la cuota y un débito automático (semanal / quincenal / mensual) desde
// una fecha. Los descuentos ocurren solos: la app los cuenta en cada período,
// cierre o no el usuario. Lo que se escribe en "Pagos" es el abono adicional.

const DEBITO_FRECUENCIAS = { semanal: 'Semanal', quincenal: 'Quincenal', mensual: 'Mensual' };
// Cuotas por mes según frecuencia (para proyectar en meses)
const DEBITO_POR_MES     = { semanal: 52 / 12, quincenal: 26 / 12, mensual: 1 };

function _fechaDate(fecha) {               // 'dd/mm/yyyy' -> Date (00:00)
  const [d, m, y] = fecha.split('/').map(Number);
  return new Date(y, m - 1, d);
}

function _isoDate(iso) {                   // 'yyyy-mm-dd' -> Date (00:00)
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function _hoyDate() {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function _tarjeta(tId) { return state.tarjetas.find(t => t.id === tId); }

// Tasa mensual efectiva (decimal) a partir de lo configurado
function tasaMensual(t) {
  if (!t?.tasa) return 0;
  const r = t.tasa / 100;
  return t.tasaTipo === 'anual' ? Math.pow(1 + r, 1 / 12) - 1 : r;
}

function tieneDebito(t) {
  return !!(t && t.tipo === 'CR' && t.debito?.frecuencia && t.debito?.desde && t.valorCuota > 0);
}

// Fecha del k-ésimo descuento (k = 0 es el primero)
function _fechaDebito(t, k) {
  const ini = _isoDate(t.debito.desde);
  const f   = t.debito.frecuencia;
  if (f === 'semanal')   return new Date(ini.getFullYear(), ini.getMonth(), ini.getDate() + 7 * k);
  if (f === 'quincenal') return new Date(ini.getFullYear(), ini.getMonth(), ini.getDate() + 14 * k);
  const ultimoDia = new Date(ini.getFullYear(), ini.getMonth() + k + 1, 0).getDate();
  return new Date(ini.getFullYear(), ini.getMonth() + k, Math.min(ini.getDate(), ultimoDia));
}

// Fechas de descuento en (desdeExcl, hastaIncl], sin pasar del número de cuotas
function fechasDebito(t, desdeExcl, hastaIncl) {
  const out = [];
  if (!tieneDebito(t)) return out;
  const max = t.numCuotas || 2000;
  for (let k = 0; k < max; k++) {
    const d = _fechaDebito(t, k);
    if (d > hastaIncl) break;
    if (!desdeExcl || d > desdeExcl) out.push(d);
  }
  return out;
}

// Rango de fechas que cubre un período: (cierre anterior, cierre actual o hoy]
function _rangoPeriodo(idx) {
  const p = state.periodos[idx];
  return {
    desde: _fechaDate(state.periodos[idx - 1].fecha),
    hasta: p.cerrado ? _fechaDate(p.fecha) : _hoyDate(),
  };
}

// Total descontado automáticamente en un período
function getDebitoAuto(idx, tId) {
  const p = state.periodos[idx];
  if (idx === 0 || p.esInicial) return 0;
  const t = _tarjeta(tId);
  if (!tieneDebito(t)) return 0;
  const { desde, hasta } = _rangoPeriodo(idx);
  return fechasDebito(t, desde, hasta).length * t.valorCuota;
}

// Pagos del período = abono/pago escrito + descuentos automáticos
function getPagos(idx, tId) {
  const p = state.periodos[idx];
  if (p.esInicial) return 0;
  return (p.tarjetas[tId]?.pagos || 0) + getDebitoAuto(idx, tId);
}

// Deuda calculada para créditos con débito: saldo anterior + interés de los días
function _deudaAuto(idx, tId, saldoPrev) {
  const t = _tarjeta(tId);
  if (!tieneDebito(t) || saldoPrev <= 0) return null;
  const i = tasaMensual(t);
  if (!i) return null;
  const { desde, hasta } = _rangoPeriodo(idx);
  const dias = Math.max(0, (hasta - desde) / 86400000);
  return Math.round(saldoPrev * Math.pow(1 + i, dias / 30.4375));
}

// Si no se ingresó deudaActual (es 0), hereda el saldo del periodo anterior.
// En créditos con débito automático y tasa, le suma el interés de los días.
function getDeudaEfectiva(idx, tId) {
  const da = state.periodos[idx].tarjetas[tId]?.deudaActual || 0;
  if (da === 0 && idx > 0) {
    const prev = getSaldo(idx - 1, tId);
    const auto = _deudaAuto(idx, tId, prev);
    return auto !== null ? auto : prev;
  }
  return da;
}

// Saldo de un periodo para una tarjeta
// - Periodo inicial: saldoInicial (editable)
// - Periodo normal: deudaEfectiva - pagos
function getSaldo(idx, tId) {
  const p = state.periodos[idx];
  if (p.esInicial) return p.tarjetas[tId]?.saldoInicial || 0;
  return getDeudaEfectiva(idx, tId) - getPagos(idx, tId);
}

// Gastos = Deuda Efectiva - Saldo del periodo anterior
function getGastos(idx, tId) {
  if (idx === 0) return 0;
  const p = state.periodos[idx];
  if (p.esInicial) return 0;
  return getDeudaEfectiva(idx, tId) - getSaldo(idx - 1, tId);
}

// Suma de un campo para todas las tarjetas de un tipo (TC o CR)
function sumaTotal(idx, tipo, campo) {
  return state.tarjetas
    .filter(t => t.tipo === tipo)
    .reduce((sum, t) => {
      if (campo === 'gastos')      return sum + getGastos(idx, t.id);
      if (campo === 'saldo')       return sum + getSaldo(idx, t.id);
      if (campo === 'deudaActual') return sum + getDeudaEfectiva(idx, t.id);
      if (campo === 'pagos')       return sum + getPagos(idx, t.id);
      return sum + (state.periodos[idx].tarjetas[t.id]?.[campo] || 0);
    }, 0);
}

// ── Actualizacion dinamica de celdas (sin re-render) ─────────────────────────

function actualizarTotalesFila(pId, idx, prefijo, campo) {
  const tc = sumaTotal(idx, 'TC', campo);
  const cr = sumaTotal(idx, 'CR', campo);
  const od = sumaTotal(idx, 'OD', campo);
  fijarCelda(`${prefijo}TC_${pId}`, tc);
  fijarCelda(`${prefijo}CR_${pId}`, cr);
  fijarCelda(`${prefijo}OD_${pId}`, od);
  fijarCelda(`${prefijo}T_${pId}`,  tc + cr + od);
}

function actualizarGastosNextPeriodo(idx) {
  if (idx + 1 >= state.periodos.length) return;
  const nextIdx = idx + 1;
  const nextId  = state.periodos[nextIdx].id;

  state.tarjetas.forEach(t => fijarCelda(`gc_${nextId}_${t.id}`, getGastos(nextIdx, t.id)));
  actualizarTotalesFila(nextId, nextIdx, 'g', 'gastos');
}

function actualizarCeldas(periodoId) {
  const idx = state.periodos.findIndex(p => p.id === periodoId);
  const p   = state.periodos[idx];

  if (p.esInicial) {
    actualizarTotalesFila(periodoId, idx, 'si', 'saldo');
    actualizarGastosNextPeriodo(idx);
    return;
  }

  // Celdas calculadas por tarjeta
  state.tarjetas.forEach(t => {
    fijarCelda(`gc_${periodoId}_${t.id}`, getGastos(idx, t.id));
    fijarCelda(`sc_${periodoId}_${t.id}`, getSaldo(idx, t.id));
  });

  // Totales de cada fila
  actualizarTotalesFila(periodoId, idx, 'da', 'deudaActual');
  actualizarTotalesFila(periodoId, idx, 'g',  'gastos');
  actualizarTotalesFila(periodoId, idx, 'p',  'pagos');
  actualizarTotalesFila(periodoId, idx, 's',  'saldo');

  actualizarGastosNextPeriodo(idx);
}

// ── Render ───────────────────────────────────────────────────────────────────

function mkTd(className) {
  const td = document.createElement('td');
  if (className) td.className = className;
  return td;
}

function mkInput(valor, onCambio) {
  const input = document.createElement('input');
  input.type      = 'text';
  input.className = 'input-valor';
  input.value     = valor === 0 ? '' : formatCOP(valor);
  input._valor    = valor;

  input.addEventListener('focus', () => {
    const num = input._valor || 0;
    input.value = num === 0 ? '' : formatMiles(num);
    input.select();
  });

  input.addEventListener('input', () => {
    const raw = input.value.replace(/\./g, '').replace(/[^\d]/g, '');
    const num = parseInt(raw, 10) || 0;
    input._valor = num;
    if (raw) {
      input.value = formatMiles(num);
      input.setSelectionRange(input.value.length, input.value.length);
    }
    onCambio(num);
  });

  input.addEventListener('blur', () => {
    const num = input._valor || 0;
    input.value = num === 0 ? '' : formatCOP(num);
  });

  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
  });

  return input;
}

function agregarTotales(tr, pId, prefijo, tc, cr, od) {
  const tdTC = mkTd('col-total col-tc');
  tdTC.id    = `${prefijo}TC_${pId}`;
  tdTC.textContent = formatCOP(tc);

  const tdCR = mkTd('col-total col-cr');
  tdCR.id    = `${prefijo}CR_${pId}`;
  tdCR.textContent = formatCOP(cr);

  const tdOD = mkTd('col-total col-od');
  tdOD.id    = `${prefijo}OD_${pId}`;
  tdOD.textContent = formatCOP(od);

  const tdT  = mkTd('col-total col-gen');
  tdT.id     = `${prefijo}T_${pId}`;
  tdT.textContent = formatCOP(tc + cr + od);

  tr.appendChild(tdTC);
  tr.appendChild(tdCR);
  tr.appendChild(tdOD);
  tr.appendChild(tdT);
}

// Primer periodo: solo fila "Saldo Inicial"
function renderPeriodoInicial(p, idx, tbody) {
  const tr = document.createElement('tr');
  tr.className = 'fila-saldoInicial';

  const tdF = mkTd('col-fecha');
  tdF.textContent = p.fecha;
  tr.appendChild(tdF);

  const tdE = mkTd('col-estado');
  tdE.textContent = 'Saldo Inicial';
  tr.appendChild(tdE);

  tarjetasVisibles().forEach(t => {
    const td = mkTd('col-valor');
    if (!p.cerrado) {
      td.appendChild(mkInput(p.tarjetas[t.id]?.saldoInicial || 0, v => {
        p.tarjetas[t.id].saldoInicial = v;
        guardar();
        actualizarCeldas(p.id);
      }));
    } else {
      td.textContent = formatCOP(p.tarjetas[t.id]?.saldoInicial || 0);
    }
    tr.appendChild(td);
  });

  agregarTotales(tr, p.id, 'si', sumaTotal(idx, 'TC', 'saldo'), sumaTotal(idx, 'CR', 'saldo'), sumaTotal(idx, 'OD', 'saldo'));
  tbody.appendChild(tr);
}

// Periodos normales: Deuda Actual / Gastos / Pagos / Saldo
function renderPeriodoNormal(p, idx, tbody) {
  const FILAS = [
    { key: 'deudaActual', label: 'Deuda Actual', calculado: false, prefijo: 'da' },
    { key: 'gastos',      label: 'Gastos',        calculado: true,  prefijo: 'g'  },
    { key: 'pagos',       label: 'Pagos',         calculado: false, prefijo: 'p'  },
    { key: 'saldo',       label: 'Saldo',         calculado: true,  prefijo: 's'  },
  ];

  FILAS.forEach((fila, fi) => {
    const tr = document.createElement('tr');
    tr.className = `fila-${fila.key}`;

    const tdF = mkTd('col-fecha');
    if (fi === 0) tdF.textContent = p.fecha;
    tr.appendChild(tdF);

    const tdE = mkTd('col-estado');
    tdE.textContent = fila.label;
    tr.appendChild(tdE);

    tarjetasVisibles().forEach(t => {
      const td = mkTd('col-valor');

      if (fila.calculado) {
        const valor = fila.key === 'gastos' ? getGastos(idx, t.id) : getSaldo(idx, t.id);
        td.id = `${fila.prefijo}c_${p.id}_${t.id}`;
        td.textContent = formatCOP(valor);

      } else if (tieneDebito(t) && fila.key === 'pagos') {
        // Descuento automático (fijo, no editable) + abono opcional
        const deb = getDebitoAuto(idx, t.id);
        const lock = document.createElement('div');
        lock.className = 'celda-debito';
        lock.title     = 'Descuento automático: ocurre aunque no cierres el período';
        lock.textContent = `🔒 ${formatCOP(deb)}`;
        td.appendChild(lock);
        if (!p.cerrado) {
          const inp = mkInput(p.tarjetas[t.id]?.pagos || 0, v => {
            p.tarjetas[t.id].pagos = v;
            guardar();
            actualizarCeldas(p.id);
          });
          inp.placeholder = '+ abono';
          td.appendChild(inp);
        } else if (p.tarjetas[t.id]?.pagos) {
          const ab = document.createElement('div');
          ab.className   = 'celda-abono';
          ab.textContent = `+ ${formatCOP(p.tarjetas[t.id].pagos)} abono`;
          td.appendChild(ab);
        }

      } else if (tieneDebito(t) && fila.key === 'deudaActual') {
        // Se calcula sola con la tasa; se puede corregir escribiendo el valor del extracto
        if (!p.cerrado) {
          const inp = mkInput(p.tarjetas[t.id]?.deudaActual || 0, v => {
            p.tarjetas[t.id].deudaActual = v;
            guardar();
            actualizarCeldas(p.id);
          });
          inp.placeholder = `${formatCOP(getDeudaEfectiva(idx, t.id))} auto`;
          inp.title = 'Calculada con la tasa. Escribe el valor del extracto para corregirla.';
          td.appendChild(inp);
        } else {
          td.textContent = formatCOP(getDeudaEfectiva(idx, t.id));
          if (!p.tarjetas[t.id]?.deudaActual) td.classList.add('celda-auto');
        }

      } else if (!p.cerrado) {
        td.appendChild(mkInput(p.tarjetas[t.id]?.[fila.key] || 0, v => {
          p.tarjetas[t.id][fila.key] = v;
          guardar();
          actualizarCeldas(p.id);
        }));

      } else {
        td.textContent = formatCOP(p.tarjetas[t.id]?.[fila.key] || 0);
      }

      tr.appendChild(td);
    });

    agregarTotales(tr, p.id, fila.prefijo,
      sumaTotal(idx, 'TC', fila.key),
      sumaTotal(idx, 'CR', fila.key),
      sumaTotal(idx, 'OD', fila.key));

    tbody.appendChild(tr);
  });
}

function renderPeriodo(p, idx) {
  const tbody = document.getElementById('tabla-body');

  if (!p.cerrado) {
    const trInd = document.createElement('tr');
    trInd.className = 'fila-indicador';
    const td = document.createElement('td');
    td.colSpan = tarjetasVisibles().length + 6;
    td.innerHTML = '<span class="badge-activo">● Período activo</span>';
    trInd.appendChild(td);
    tbody.appendChild(trInd);
  }

  if (p.esInicial) renderPeriodoInicial(p, idx, tbody);
  else             renderPeriodoNormal(p, idx, tbody);

  const trSep = document.createElement('tr');
  trSep.className = 'fila-separador';
  const tdSep = document.createElement('td');
  tdSep.colSpan = tarjetasVisibles().length + 6;
  trSep.appendChild(tdSep);
  tbody.appendChild(trSep);
}

// ── (reservado) ──────────────────────────────────────────────────────────────

function renderAcordeonPeriodo(p, idx, contenedor) {
  const esInicial = p.esInicial;
  const tcTotal   = sumaTotal(idx, 'TC', 'saldo');
  const crTotal   = sumaTotal(idx, 'CR', 'saldo');
  const total     = tcTotal + crTotal;

  const card = document.createElement('div');
  card.className = 'ac-card' + (p.cerrado ? '' : ' ac-activo');

  // Header del acordeón
  const header = document.createElement('div');
  header.className = 'ac-header';
  header.innerHTML = `
    <div class="ac-header-left">
      ${!p.cerrado ? '<span class="ac-badge">● Activo</span>' : ''}
      <span class="ac-fecha">${p.fecha}</span>
      <span class="ac-label">${esInicial ? 'Saldo Inicial' : 'Período'}</span>
    </div>
    <div class="ac-header-right">
      <span class="ac-total">${formatCOP(total)}</span>
      <span class="ac-chevron">▾</span>
    </div>`;

  // Cuerpo del acordeón (empieza abierto si es activo)
  const body = document.createElement('div');
  body.className = 'ac-body' + (!p.cerrado ? ' ac-open' : '');

  // Filas por tarjeta
  tarjetasVisibles().forEach(t => {
    const tData   = p.tarjetas[t.id] || {};
    const saldo   = getSaldo(idx, t.id);
    const gastos  = getGastos(idx, t.id);
    const debAuto = esInicial ? 0 : getDebitoAuto(idx, t.id);

    const row = document.createElement('div');
    row.className = 'ac-row';

    if (esInicial) {
      // Saldo inicial: una sola fila editable
      const inputEl = !p.cerrado ? `<input type="text" class="ac-input" data-tid="${t.id}" data-pid="${p.id}" value="${tData.saldoInicial ? formatCOP(tData.saldoInicial) : ''}">` : `<span class="ac-val">${formatCOP(tData.saldoInicial || 0)}</span>`;
      row.innerHTML = `<span class="ac-nombre">${t.nombre}</span>${inputEl}`;
    } else {
      row.innerHTML = `
        <span class="ac-nombre">${t.nombre}</span>
        <div class="ac-valores">
          <div class="ac-fila-val">
            <span class="ac-etiq">Deuda</span>
            ${!p.cerrado
              ? `<input type="text" class="ac-input" data-campo="deudaActual" data-tid="${t.id}" data-pid="${p.id}" value="${tData.deudaActual ? formatCOP(tData.deudaActual) : ''}">`
              : `<span class="ac-val">${formatCOP(tData.deudaActual || 0)}</span>`}
          </div>
          <div class="ac-fila-val">
            <span class="ac-etiq ac-gastos">Gastos</span>
            <span class="ac-val ac-gastos">${formatCOP(gastos)}</span>
          </div>
          <div class="ac-fila-val">
            <span class="ac-etiq">${tieneDebito(t) ? `Abono <span class="ac-lock">🔒 ${formatCOP(debAuto)}</span>` : 'Pagos'}</span>
            ${!p.cerrado
              ? `<input type="text" class="ac-input" data-campo="pagos" data-tid="${t.id}" data-pid="${p.id}" value="${tData.pagos ? formatCOP(tData.pagos) : ''}">`
              : `<span class="ac-val">${formatCOP(tData.pagos || 0)}</span>`}
          </div>
          <div class="ac-fila-val ac-fila-saldo">
            <span class="ac-etiq">Saldo</span>
            <span class="ac-val ac-saldo-val" data-sid="${p.id}-${t.id}">${formatCOP(saldo)}</span>
          </div>
        </div>`;
    }

    body.appendChild(row);
  });

  // Totales al pie
  const footer = document.createElement('div');
  footer.className = 'ac-footer';
  footer.innerHTML = `
    <div class="ac-total-row"><span>Total TC</span><span>${formatCOP(tcTotal)}</span></div>
    <div class="ac-total-row"><span>Total CR</span><span>${formatCOP(crTotal)}</span></div>
    <div class="ac-total-row ac-total-gen"><span>Total</span><span>${formatCOP(total)}</span></div>`;
  body.appendChild(footer);

  // Toggle acordeón
  header.addEventListener('click', () => {
    body.classList.toggle('ac-open');
    header.querySelector('.ac-chevron').textContent = body.classList.contains('ac-open') ? '▾' : '▸';
  });

  card.appendChild(header);
  card.appendChild(body);
  contenedor.appendChild(card);

  // Inputs del acordeón — misma lógica que la tabla
  card.querySelectorAll('.ac-input').forEach(input => {
    const pid   = Number(input.dataset.pid);
    const tid   = input.dataset.tid;
    const campo = input.dataset.campo || 'saldoInicial';
    const periodoObj = state.periodos.find(x => x.id === pid);
    if (!periodoObj) return;

    input.addEventListener('focus', () => {
      const num = periodoObj.tarjetas[tid]?.[campo] || 0;
      input.value = num === 0 ? '' : formatMiles(num);
      input.select();
    });
    input.addEventListener('input', () => {
      const raw = input.value.replace(/\./g, '').replace(/[^\d]/g, '');
      const num = parseInt(raw, 10) || 0;
      input._valor = num;
      if (raw) {
        input.value = formatMiles(num);
        input.setSelectionRange(input.value.length, input.value.length);
      }
      periodoObj.tarjetas[tid][campo] = num;
      guardar();
      const idxP = state.periodos.findIndex(x => x.id === pid);
      const saldoEl = card.querySelector(`[data-sid="${pid}-${tid}"]`);
      if (saldoEl) saldoEl.textContent = formatCOP(getSaldo(idxP, tid));
    });
    input.addEventListener('blur', () => {
      const num = periodoObj.tarjetas[tid]?.[campo] || 0;
      input.value = num === 0 ? '' : formatCOP(num);
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    });
  });
}

function rerenderAcordeon() {
  const contenedor = document.getElementById('acordeon-body');
  if (!contenedor) return;
  contenedor.innerHTML = '';
  state.periodos.forEach((p, i) => renderAcordeonPeriodo(p, i, contenedor));
}

function renderHeader() {
  const thead = document.getElementById('tabla-header');
  thead.innerHTML = '';
  const tr = document.createElement('tr');

  ['Fecha', 'Estado'].forEach(n => {
    const th = document.createElement('th');
    th.textContent = n;
    tr.appendChild(th);
  });

  tarjetasVisibles().forEach(t => {
    const th = document.createElement('th');
    th.textContent = t.nombre;
    tr.appendChild(th);
  });

  ['Total TC', 'Total CR', 'Total OD', 'Total'].forEach(n => {
    const th = document.createElement('th');
    th.className = 'th-total';
    th.textContent = n;
    tr.appendChild(th);
  });

  thead.appendChild(tr);
}

function toggleHistorial() {
  _mostrarTodosP = !_mostrarTodosP;
  rerenderTabla();
}

function rerenderTabla() {
  const wrapper    = document.querySelector('.tabla-wrapper');
  const scrollLeft = wrapper?.scrollLeft || 0;
  const tbody      = document.getElementById('tabla-body');
  tbody.innerHTML  = '';

  const total   = state.periodos.length;
  const VISIBLE = 3;
  const desde   = (!_mostrarTodosP && total > VISIBLE) ? total - VISIBLE : 0;
  const cols    = tarjetasVisibles().length + 6;

  if (desde > 0) {
    const tr = document.createElement('tr');
    tr.className = 'fila-historial';
    const td = document.createElement('td');
    td.colSpan = cols;
    td.innerHTML = `<button class="btn-ver-historial" onclick="toggleHistorial()">+ Ver ${desde} período${desde !== 1 ? 's' : ''} anterior${desde !== 1 ? 'es' : ''}</button>`;
    tr.appendChild(td);
    tbody.appendChild(tr);
  } else if (_mostrarTodosP && total > VISIBLE) {
    const tr = document.createElement('tr');
    tr.className = 'fila-historial';
    const td = document.createElement('td');
    td.colSpan = cols;
    td.innerHTML = `<button class="btn-ver-historial btn-colapsar" onclick="toggleHistorial()">− Mostrar solo los últimos ${VISIBLE} períodos</button>`;
    tr.appendChild(td);
    tbody.appendChild(tr);
  }

  state.periodos.forEach((p, i) => { if (i >= desde) renderPeriodo(p, i); });
  if (wrapper) wrapper.scrollLeft = scrollLeft;
  rerenderAcordeon();
}

// ── Eventos ──────────────────────────────────────────────────────────────────

async function cerrarYCrearPeriodo() {
  const actual = state.periodos.find(p => !p.cerrado);
  if (!actual) return;

  const ok = await dlgConfirm(
    'Cerrar período',
    `¿Cerrar el período del <strong>${actual.fecha}</strong> y crear uno nuevo?<br><br>Se creará un nuevo período en blanco con fecha de hoy.`,
    'warning',
    'Cerrar y crear nuevo'
  );
  if (!ok) return;

  actual.cerrado = true;
  actual.fecha   = hoy();

  const tarjetas = {};
  state.tarjetas.forEach(t => { tarjetas[t.id] = { deudaActual: 0, pagos: 0 }; });

  state.periodos.push({
    id:        Date.now(),
    fecha:     hoy(),
    esInicial: false,
    cerrado:   false,
    tarjetas
  });

  guardar();
  renderHeader();
  rerenderTabla();
}

async function limpiarDatos() {
  const ok = await dlgConfirm(
    'Reiniciar datos',
    'Se borrarán <strong>todos los períodos y columnas</strong> y empezarás desde cero.<br><br>Esta acción no se puede deshacer.',
    'danger',
    'Sí, reiniciar'
  );
  if (ok) {
    iniciarNuevo();
    renderHeader();
    rerenderTabla();
  }
}

// ── Gastos fijos (no son deudas) ──────────────────────────────────────────────
// state.gastosFijos = [{ id, nombre, valor, frecuencia, variable, fecha }]
// - frecuencia: cada cuántos meses se paga (mensual … anual)
// - variable:   true si el valor cambia (servicios): el valor es un promedio
// - fecha:      'yyyy-mm-dd' de un pago (sirve de referencia para el próximo)
// Viven aparte de tarjetas/periodos: no afectan saldos ni totales de deuda.

const GASTO_FRECUENCIAS = {
  mensual:    { label: 'Mensual',    meses: 1 },
  bimestral:  { label: 'Bimestral',  meses: 2 },
  trimestral: { label: 'Trimestral', meses: 3 },
  semestral:  { label: 'Semestral',  meses: 6 },
  anual:      { label: 'Anual',      meses: 12 },
};

function gastosFijos() {
  return Array.isArray(state.gastosFijos) ? state.gastosFijos : [];
}

// Equivalente mensual (el predial anual de $1.200.000 = $100.000 al mes)
function gastoMensual(g) {
  const meses = GASTO_FRECUENCIAS[g.frecuencia]?.meses || 1;
  return Math.round((g.valor || 0) / meses);
}

function totalGastosFijosMes(lista = gastosFijos()) {
  return lista.reduce((s, g) => s + gastoMensual(g), 0);
}

// Próxima fecha de pago (>= hoy) a partir de la fecha de referencia
function proximoPagoGasto(g) {
  if (!g.fecha) return null;
  const meses = GASTO_FRECUENCIAS[g.frecuencia]?.meses || 1;
  const ini   = _isoDate(g.fecha);
  const hoyD  = _hoyDate();
  for (let k = 0; k < 1200; k++) {
    const m  = ini.getMonth() + k * meses;
    const ud = new Date(ini.getFullYear(), m + 1, 0).getDate();
    const d  = new Date(ini.getFullYear(), m, Math.min(ini.getDate(), ud));
    if (d >= hoyD) return d;
  }
  return null;
}

// Copia de trabajo mientras el modal está abierto (se aplica con "Guardar cambios")
let _gastosDraft    = [];
let _gastosSnapshot = '[]';

function _normGastos(lista) {
  return JSON.stringify(lista
    .filter(g => g.nombre.trim() && g.valor > 0)
    .map(g => ({ id: g.id, nombre: g.nombre.trim(), valor: g.valor, frecuencia: g.frecuencia, variable: !!g.variable, fecha: g.fecha || '' })));
}

function renderListaGastos() {
  const ul = document.getElementById('lista-gastos');
  if (!ul) return;
  ul.innerHTML = '';

  _gastosDraft.forEach(g => {
    const li = document.createElement('li');
    li.className = 'gf-item';
    li.innerHTML = `
      <input class="input-nombre-col gf-nombre" type="text" maxlength="30" placeholder="Ej: Seguro moto">
      <label class="col-item-label"><span>Valor</span>
        <input class="input-meta input-meta-cuota gf-valor" type="text" inputmode="numeric" placeholder="$ 0">
      </label>
      <label class="col-item-label"><span>Se paga</span>
        <select class="input-meta-select gf-frec">
          ${Object.entries(GASTO_FRECUENCIAS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('')}
        </select>
      </label>
      <label class="col-item-label"><span>Tipo</span>
        <select class="input-meta-select gf-tipo">
          <option value="fijo">Valor fijo</option>
          <option value="variable">Variable (promedio)</option>
        </select>
      </label>
      <label class="col-item-label"><span>Fecha de pago</span>
        <input class="input-meta input-meta-fecha gf-fecha" type="date">
      </label>
      <span class="gf-equiv"></span>
      <button type="button" class="btn-eliminar-col gf-borrar">Eliminar</button>`;

    const $ = sel => li.querySelector(sel);
    const nombre = $('.gf-nombre'), valor = $('.gf-valor'), frec = $('.gf-frec'),
          tipo = $('.gf-tipo'), fecha = $('.gf-fecha'), equiv = $('.gf-equiv');

    nombre.value = g.nombre;
    valor.value  = g.valor ? formatCOP(g.valor) : '';
    frec.value   = g.frecuencia;
    tipo.value   = g.variable ? 'variable' : 'fijo';
    fecha.value  = g.fecha || '';

    const pintarEquiv = () => {
      equiv.textContent = g.frecuencia !== 'mensual' && g.valor
        ? `≈ ${formatCOP(gastoMensual(g))}/mes` : '';
    };
    const cambio = () => { pintarEquiv(); pintarTotalGastos(); verificarCambiosModal(); };

    nombre.addEventListener('input', () => { g.nombre = nombre.value; cambio(); });
    valor.addEventListener('focus', () => { valor.value = g.valor ? formatMiles(g.valor) : ''; valor.select(); });
    valor.addEventListener('input', () => {
      g.valor = leerNumero(valor.value);
      valor.value = g.valor ? formatMiles(g.valor) : '';
      cambio();
    });
    valor.addEventListener('blur', () => { valor.value = g.valor ? formatCOP(g.valor) : ''; });
    frec.addEventListener('change',  () => { g.frecuencia = frec.value; cambio(); });
    tipo.addEventListener('change',  () => { g.variable = tipo.value === 'variable'; cambio(); });
    fecha.addEventListener('change', () => { g.fecha = fecha.value; cambio(); });
    $('.gf-borrar').addEventListener('click', () => {
      _gastosDraft = _gastosDraft.filter(x => x !== g);
      renderListaGastos();
      verificarCambiosModal();
    });

    pintarEquiv();
    ul.appendChild(li);
  });

  if (!_gastosDraft.length) ul.innerHTML = '<li class="gf-vacio">Aún no tienes gastos fijos.</li>';
  pintarTotalGastos();
}

function pintarTotalGastos() {
  const el = document.getElementById('gastos-total');
  if (!el) return;
  const validos = _gastosDraft.filter(g => g.valor > 0);
  const total   = totalGastosFijosMes(validos);
  const ingreso = leerNumero(document.getElementById('input-ingreso')?.value || '');
  el.textContent = validos.length
    ? `Total al mes: ${formatCOP(total)}${ingreso ? ` · ${Math.round(total / ingreso * 100)} % del ingreso` : ''}`
    : '';
}

function agregarGastoFijo() {
  _gastosDraft.push({ id: 'g' + Date.now(), nombre: '', valor: 0, frecuencia: 'mensual', variable: false, fecha: '' });
  renderListaGastos();
  const inputs = document.querySelectorAll('#lista-gastos .gf-nombre');
  inputs[inputs.length - 1]?.focus();
}

// ── Gestión de columnas ───────────────────────────────────────────────────────

// Snapshot de nombres al abrir — permite cancelar sin guardar
let _nombresSnapshot = [];

function abrirModal() {
  // El modal se abre siempre; si algo falla al llenarlo, queda registrado en consola
  try {
    _nombresSnapshot = state.tarjetas.map(t => ({ id: t.id, nombre: t.nombre, diaPago: t.diaPago, valorCuota: t.valorCuota, oculta: !!t.oculta, cfg: JSON.stringify(_cfgCredito(t)) }));
    renderListaColumnas();
    const inputIng = document.getElementById('input-ingreso');
    inputIng.value = state.ingresoMensual ? formatCOP(state.ingresoMensual) : '';
    _gastosDraft    = gastosFijos().map(g => ({ ...g }));
    _gastosSnapshot = _normGastos(_gastosDraft);
    renderListaGastos();
    if (window.iaRefrescarModal) iaRefrescarModal();
    verificarCambiosModal();
  } catch (err) {
    console.error('Error al abrir Mis Cuentas:', err);
  }
  document.getElementById('modal-overlay').classList.remove('hidden');
}

function cerrarModal(guardar = false) {
  if (!guardar) {
    _nombresSnapshot.forEach(snap => {
      const t = state.tarjetas.find(t => t.id === snap.id);
      if (t) {
        t.nombre = snap.nombre;
        if (snap.diaPago)    t.diaPago    = snap.diaPago;    else delete t.diaPago;
        if (snap.valorCuota) t.valorCuota = snap.valorCuota; else delete t.valorCuota;
        if (snap.oculta)     t.oculta     = true;            else delete t.oculta;
      }
    });
  }
  document.getElementById('modal-overlay').classList.add('hidden');
  document.getElementById('nueva-nombre').value = '';
  aplicarSyncPendiente();
}

function verificarCambiosModal() {
  const hayCambios = _nombresSnapshot.some(snap => {
    const inputN = document.getElementById(`input-col-${snap.id}`);
    const inputD = document.getElementById(`input-dia-${snap.id}`);
    const inputC = document.getElementById(`input-cuota-${snap.id}`);
    const nombreCambio = inputN && inputN.value.trim() !== snap.nombre;
    const diaCambio    = inputD && (inputD.value || '') !== String(snap.diaPago || '');
    const cuotaActual  = inputC ? (parseInt(inputC.value.replace(/[^\d]/g, ''), 10) || 0) : 0;
    const cuotaCambio  = inputC && cuotaActual !== (snap.valorCuota || 0);
    const t            = state.tarjetas.find(x => x.id === snap.id);
    const ocultaCambio = t && !!t.oculta !== snap.oculta;
    const cfgLeida     = _leerCfgCredito(snap.id);
    const cfgCambio    = cfgLeida && JSON.stringify(cfgLeida) !== snap.cfg;
    return nombreCambio || diaCambio || cuotaCambio || ocultaCambio || cfgCambio;
  });
  const inputIng      = document.getElementById('input-ingreso');
  const ingresoCambio = inputIng && leerNumero(inputIng.value) !== (state.ingresoMensual || 0);
  const gastosCambio  = _normGastos(_gastosDraft) !== _gastosSnapshot;
  const btn = document.getElementById('modal-guardar');
  if (btn) btn.disabled = !(hayCambios || ingresoCambio || gastosCambio);
}

function leerNumero(txt) {
  return parseInt(String(txt).replace(/[^\d]/g, ''), 10) || 0;
}

// Configuración pactada de un crédito (tasa, cuotas, débito) en forma normalizada
function _cfgCredito(t) {
  return {
    tasa:       t.tasa || 0,
    tasaTipo:   t.tasa ? (t.tasaTipo || 'mensual') : '',
    numCuotas:  t.numCuotas || 0,
    frecuencia: t.debito?.frecuencia || '',
    desde:      t.debito?.desde || '',
  };
}

// Lee los campos del modal para un crédito (null si no es crédito)
function _leerCfgCredito(tId) {
  const tasaEl = document.getElementById(`input-tasa-${tId}`);
  if (!tasaEl) return null;
  const tasa = parseFloat(String(tasaEl.value).replace(',', '.')) || 0;
  const frecuencia = document.getElementById(`input-frec-${tId}`).value;
  return {
    tasa,
    tasaTipo:   tasa ? document.getElementById(`input-tasatipo-${tId}`).value : '',
    numCuotas:  parseInt(document.getElementById(`input-ncuotas-${tId}`).value, 10) || 0,
    frecuencia,
    desde:      frecuencia ? document.getElementById(`input-desde-${tId}`).value : '',
  };
}

function _aplicarCfgCredito(t, c) {
  if (c.tasa > 0) { t.tasa = c.tasa; t.tasaTipo = c.tasaTipo; } else { delete t.tasa; delete t.tasaTipo; }
  if (c.numCuotas > 0) t.numCuotas = c.numCuotas; else delete t.numCuotas;
  if (c.frecuencia && c.desde) t.debito = { frecuencia: c.frecuencia, desde: c.desde };
  else delete t.debito;
}

function guardarCambiosModal() {
  const ingreso = leerNumero(document.getElementById('input-ingreso').value);
  if (ingreso > 0) state.ingresoMensual = ingreso; else delete state.ingresoMensual;

  const gastos = JSON.parse(_normGastos(_gastosDraft));
  if (gastos.length) state.gastosFijos = gastos; else delete state.gastosFijos;

  state.tarjetas.forEach(t => {
    const inputN = document.getElementById(`input-col-${t.id}`);
    if (inputN) {
      const nuevoNombre = inputN.value.trim();
      if (nuevoNombre) t.nombre = nuevoNombre;
    }
    const inputD = document.getElementById(`input-dia-${t.id}`);
    if (inputD) {
      const dia = parseInt(inputD.value, 10);
      if (dia >= 1 && dia <= 31) t.diaPago = dia; else delete t.diaPago;
    }
    const inputC = document.getElementById(`input-cuota-${t.id}`);
    if (inputC) {
      const cuota = parseInt(inputC.value.replace(/[^\d]/g, ''), 10) || 0;
      if (cuota > 0) t.valorCuota = cuota; else delete t.valorCuota;
    }
    const cfg = _leerCfgCredito(t.id);
    if (cfg) _aplicarCfgCredito(t, cfg);
  });
  guardar();
  renderHeader();
  rerenderTabla();
  if (window.actualizarNotificaciones) actualizarNotificaciones();
  cerrarModal(true);
}

function mkMetaInput(id, placeholder, value, type = 'text') {
  const input = document.createElement('input');
  input.type        = type;
  input.id          = id;
  input.className   = 'input-meta';
  input.placeholder = placeholder;
  input.value       = value;
  if (type === 'number') { input.min = 1; input.max = 31; }
  input.addEventListener('input', verificarCambiosModal);
  return input;
}

function renderListaColumnas() {
  ['TC', 'CR', 'OD'].forEach(tipo => {
    const lista   = document.getElementById(`lista-${tipo.toLowerCase()}`);
    lista.innerHTML = '';
    const cols    = state.tarjetas.filter(t => t.tipo === tipo);
    const esCuota = tipo === 'CR' || tipo === 'OD';

    cols.forEach(t => {
      const li = document.createElement('li');
      li.className = 'col-item' + (t.oculta ? ' col-item-oculta' : '');

      // Nombre (ocupa el espacio disponible)
      const inputNombre = document.createElement('input');
      inputNombre.type      = 'text';
      inputNombre.id        = `input-col-${t.id}`;
      inputNombre.className = 'input-nombre-col';
      inputNombre.value     = t.nombre;
      inputNombre.maxLength = 20;
      inputNombre.addEventListener('input', verificarCambiosModal);
      inputNombre.addEventListener('keydown', e => {
        if (e.key === 'Enter')  inputNombre.blur();
        if (e.key === 'Escape') { inputNombre.value = t.nombre; verificarCambiosModal(); inputNombre.blur(); }
      });
      li.appendChild(inputNombre);

      // Día de pago (label + input, todo en línea)
      const lblDia = document.createElement('label');
      lblDia.className = 'col-item-label';
      lblDia.innerHTML = '<span>Día de pago</span>';
      lblDia.appendChild(mkMetaInput(`input-dia-${t.id}`, '1–31', t.diaPago || '', 'number'));
      li.appendChild(lblDia);

      // Cuota mensual (solo CR y OD)
      if (esCuota) {
        const lblCuota = document.createElement('label');
        lblCuota.className = 'col-item-label';
        lblCuota.innerHTML = `<span>${tipo === 'CR' ? 'Valor cuota' : 'Cuota mensual'}</span>`;

        const inputCuota = document.createElement('input');
        inputCuota.type        = 'text';
        inputCuota.id          = `input-cuota-${t.id}`;
        inputCuota.className   = 'input-meta input-meta-cuota';
        inputCuota.placeholder = '$ 0';
        inputCuota.value       = t.valorCuota ? formatCOP(t.valorCuota) : '';
        inputCuota.addEventListener('focus', () => {
          const num = t.valorCuota || 0;
          inputCuota.value = num ? formatMiles(num) : '';
          inputCuota.select();
        });
        inputCuota.addEventListener('input', () => {
          const raw = inputCuota.value.replace(/\./g, '').replace(/[^\d]/g, '');
          const num = parseInt(raw, 10) || 0;
          if (raw) {
            inputCuota.value = formatMiles(num);
            inputCuota.setSelectionRange(inputCuota.value.length, inputCuota.value.length);
          }
          verificarCambiosModal();
        });
        inputCuota.addEventListener('blur', () => {
          const num = parseInt(inputCuota.value.replace(/[^\d]/g, ''), 10) || 0;
          inputCuota.value = num ? formatCOP(num) : '';
        });
        inputCuota.addEventListener('keydown', e => { if (e.key === 'Enter') inputCuota.blur(); });

        lblCuota.appendChild(inputCuota);
        li.appendChild(lblCuota);
      }

      // Créditos: tasa, número de cuotas y débito automático (nueva línea)
      if (tipo === 'CR') li.appendChild(mkConfigCredito(t));

      // Ocultar / Mostrar — no borra datos, solo la quita de la vista
      const btnOcultar = document.createElement('button');
      btnOcultar.className = 'btn-ocultar-col';
      const pintarOcultar = () => {
        btnOcultar.innerHTML = t.oculta
          ? '<i class="fa-solid fa-eye"></i> Mostrar'
          : '<i class="fa-solid fa-eye-slash"></i> Ocultar';
        btnOcultar.title = t.oculta
          ? 'Volver a mostrar esta cuenta en la tabla'
          : 'Ocultar de la tabla (ej: crédito pagado o tarjeta cancelada). No borra datos.';
        li.classList.toggle('col-item-oculta', !!t.oculta);
      };
      btnOcultar.addEventListener('click', () => {
        if (t.oculta) delete t.oculta; else t.oculta = true;
        pintarOcultar();
        verificarCambiosModal();
      });
      pintarOcultar();
      li.appendChild(btnOcultar);

      // Eliminar (al final de la línea)
      const btnEliminar = document.createElement('button');
      btnEliminar.textContent = 'Eliminar';
      btnEliminar.className   = 'btn-eliminar-col';
      if (cols.length === 1) {
        btnEliminar.disabled = true;
        btnEliminar.title    = `Debe haber al menos una columna de tipo ${tipo}`;
      }
      btnEliminar.addEventListener('click', () => eliminarColumna(t.id, t.nombre));
      li.appendChild(btnEliminar);

      lista.appendChild(li);
    });
  });
}

function mkConfigCredito(t) {
  const c   = _cfgCredito(t);
  const box = document.createElement('div');
  box.className = 'credito-config';
  box.innerHTML = `
    <label class="col-item-label"><span>Tasa %</span>
      <span class="cfg-tasa">
        <input id="input-tasa-${t.id}" class="input-meta" type="text" inputmode="decimal" placeholder="1,8" value="${c.tasa ? String(c.tasa).replace('.', ',') : ''}">
        <select id="input-tasatipo-${t.id}" class="input-meta-select">
          <option value="mensual" ${c.tasaTipo !== 'anual' ? 'selected' : ''}>Mensual</option>
          <option value="anual"   ${c.tasaTipo === 'anual' ? 'selected' : ''}>Anual (EA)</option>
        </select>
      </span>
    </label>
    <label class="col-item-label"><span>N.º cuotas</span>
      <input id="input-ncuotas-${t.id}" class="input-meta" type="number" min="1" placeholder="48" value="${c.numCuotas || ''}">
    </label>
    <label class="col-item-label"><span>Débito automático</span>
      <select id="input-frec-${t.id}" class="input-meta-select">
        <option value="">No</option>
        ${Object.entries(DEBITO_FRECUENCIAS).map(([k, v]) => `<option value="${k}" ${c.frecuencia === k ? 'selected' : ''}>${v}</option>`).join('')}
      </select>
    </label>
    <label class="col-item-label cfg-desde ${c.frecuencia ? '' : 'hidden'}"><span>Primer descuento</span>
      <input id="input-desde-${t.id}" class="input-meta input-meta-fecha" type="date" value="${c.desde}">
    </label>
    ${tieneDebito(t) ? '<button type="button" class="btn-link cfg-mov">📜 Movimientos</button>' : ''}`;

  const frec = box.querySelector(`#input-frec-${t.id}`);
  frec.addEventListener('change', () => {
    box.querySelector('.cfg-desde').classList.toggle('hidden', !frec.value);
    verificarCambiosModal();
  });
  box.querySelectorAll('input, select').forEach(el => {
    el.addEventListener('input',  verificarCambiosModal);
    el.addEventListener('change', verificarCambiosModal);
  });
  box.querySelector('.cfg-mov')?.addEventListener('click', () => verMovimientosCredito(t.id));
  return box;
}

// Historial de un crédito con débito: descuentos (🔒) y abonos (★), más recientes primero
function verMovimientosCredito(tId) {
  const t = _tarjeta(tId);
  if (!tieneDebito(t)) return;
  const movs = fechasDebito(t, null, _hoyDate()).map(d => ({ d, txt: 'Descuento automático', v: t.valorCuota, lock: true }));
  state.periodos.forEach(p => {
    if (!p.esInicial && p.tarjetas[tId]?.pagos) movs.push({ d: _fechaDate(p.fecha), txt: 'Abono', v: p.tarjetas[tId].pagos });
  });
  movs.sort((a, b) => b.d - a.d);

  const fmt = d => d.toLocaleDateString('es-CO', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const totalDeb = movs.filter(m => m.lock).length;
  const resto    = t.numCuotas ? Math.max(0, t.numCuotas - totalDeb) : null;
  const filas = movs.slice(0, 40).map(m =>
    `<tr><td>${m.lock ? '🔒' : '★'} ${fmt(m.d)}</td><td>${m.txt}</td><td style="text-align:right">${formatCOP(m.v)}</td></tr>`).join('');

  dlgAlert(`Movimientos · ${t.nombre}`, `
    <p style="margin-bottom:8px">${totalDeb} descuento(s) de ${formatCOP(t.valorCuota)} (${DEBITO_FRECUENCIAS[t.debito.frecuencia].toLowerCase()})${resto !== null ? ` · faltan ${resto} de ${t.numCuotas} cuotas` : ''}</p>
    ${movs.length ? `<table class="tabla-mov">${filas}</table>` : '<p>Aún no hay descuentos.</p>'}
    ${movs.length > 40 ? '<p style="margin-top:6px;font-size:12px">Se muestran los 40 más recientes.</p>' : ''}`, 'info');
}

async function agregarColumna() {
  const nombre = document.getElementById('nueva-nombre').value.trim();
  const tipo   = document.getElementById('nueva-tipo').value;

  if (!nombre) {
    await dlgAlert('Campo requerido', 'Ingresa un nombre para la nueva cuenta.', 'info');
    return;
  }

  // ID único basado en el nombre (sin espacios, minúsculas)
  const id = 'col_' + nombre.toLowerCase().replace(/\s+/g, '_') + '_' + Date.now();

  // Agregar a la lista de tarjetas
  state.tarjetas.push({ id, nombre, tipo });

  // Agregar a todos los periodos existentes con valores en 0
  state.periodos.forEach(p => {
    if (p.esInicial) {
      p.tarjetas[id] = { saldoInicial: 0 };
    } else {
      p.tarjetas[id] = { deudaActual: 0, pagos: 0 };
    }
  });

  guardar();
  renderHeader();
  rerenderTabla();
  renderListaColumnas();
  if (window.actualizarNotificaciones) actualizarNotificaciones();
  document.getElementById('nueva-nombre').value = '';
}

async function eliminarColumna(id, nombre) {
  const ok = await dlgConfirm(
    `Eliminar columna`,
    `¿Eliminar <strong>${nombre}</strong>?<br><br>Se borrará de todos los períodos y no se puede deshacer.`,
    'danger',
    'Eliminar'
  );
  if (!ok) return;

  // Quitar de la lista de tarjetas
  state.tarjetas = state.tarjetas.filter(t => t.id !== id);

  // Quitar de todos los periodos
  state.periodos.forEach(p => delete p.tarjetas[id]);

  guardar();
  renderHeader();
  rerenderTabla();
  renderListaColumnas();
  if (window.actualizarNotificaciones) actualizarNotificaciones();
}

// ── Init ─────────────────────────────────────────────────────────────────────

// Llamado por auth.js cuando el usuario inicia sesion
async function initApp(uid) {
  _uid = uid;

  const tieneDatos = await cargar();
  if (!tieneDatos) iniciarNuevo();
  try { iniciarSincronizacion(); } catch (err) { console.error('Sincronización:', err); }

  // Eventos primero: si algún render falla, los botones siguen funcionando
  registrarEventos();

  // Cada paso aislado: un error en uno no detiene los demás
  const pasos = [
    ['renderHeader',  () => renderHeader()],
    ['rerenderTabla', () => rerenderTabla()],
    ['initAnalisis',  () => initAnalisis()],
    ['initIA',        () => window.initIA && initIA()],
    ['initIAAnalisis',() => window.initIAAnalisis && initIAAnalisis()],
    ['initIAAnalizar',() => window.initIAAnalizar && initIAAnalizar()],
    ['notificaciones',() => window.actualizarNotificaciones && actualizarNotificaciones()],
  ];
  pasos.forEach(([nombre, fn]) => {
    try { fn(); } catch (err) { console.error(`Error en ${nombre}:`, err); }
  });
}

function registrarEventos() {
  // Eventos — solo se registran una vez
  if (!window._eventosRegistrados) {
    window._eventosRegistrados = true;

    document.getElementById('btn-nuevo-periodo').addEventListener('click', cerrarYCrearPeriodo);
    document.getElementById('btn-limpiar').addEventListener('click', limpiarDatos);
    document.getElementById('btn-columnas').addEventListener('click', abrirModal);
    document.getElementById('modal-cerrar').addEventListener('click', () => cerrarModal(false));
    document.getElementById('modal-cancelar').addEventListener('click', () => cerrarModal(false));
    document.getElementById('modal-guardar').addEventListener('click', guardarCambiosModal);
    document.getElementById('btn-agregar-col').addEventListener('click', agregarColumna);
    document.getElementById('btn-agregar-gasto').addEventListener('click', agregarGastoFijo);
    // Al terminar de editar una celda, aplica cambios de otra pestaña que estaban en espera
    document.addEventListener('focusout', () => setTimeout(() => {
      const modalAbierto = !document.getElementById('modal-overlay').classList.contains('hidden');
      if (!modalAbierto) aplicarSyncPendiente();
    }, 0));

    // Ingreso mensual: miles al escribir, formato moneda al salir
    const inputIng = document.getElementById('input-ingreso');
    inputIng.addEventListener('focus', () => {
      const num = leerNumero(inputIng.value);
      inputIng.value = num ? formatMiles(num) : '';
      inputIng.select();
    });
    inputIng.addEventListener('input', () => {
      const num = leerNumero(inputIng.value);
      inputIng.value = num ? formatMiles(num) : '';
      pintarTotalGastos();
      verificarCambiosModal();
    });
    inputIng.addEventListener('blur', () => {
      const num = leerNumero(inputIng.value);
      inputIng.value = num ? formatCOP(num) : '';
    });
    inputIng.addEventListener('keydown', e => { if (e.key === 'Enter') inputIng.blur(); });

    document.getElementById('modal-overlay').addEventListener('click', e => {
      if (e.target === document.getElementById('modal-overlay')) cerrarModal(false);
    });
  }
}
