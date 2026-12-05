// ── Análisis con IA (Claude) ─────────────────────────────────────────────────
// La API key se guarda en el documento Firestore del usuario (ver iaGetKey);
// nunca va al repositorio. Llamada directa desde el navegador (uso personal).
// Se usa fetch porque el sitio es estático, sin bundler para el SDK.

// Claude Sonnet 5.5: buen criterio a ~1/4 del costo de Fable 5.2. Razona de forma
// adaptativa por defecto; la profundidad se controla con output_config.effort.
const IA_MODELO       = 'claude-sonnet-5-5';
const IA_STORAGE_KEY  = 'cg_claude_api_key';

// Autorizado por el usuario: la key se guarda SOLO en su documento de Firestore
// (campo iaKey), así funciona en todos sus dispositivos y cada usuario de la app
// tiene la suya. Nunca se incluye en los datos enviados a la IA.
function iaGetKey() {
  return state?.iaKey || '';
}

function iaSetKey(key) {
  if (key) state.iaKey = key; else delete state.iaKey;
  guardar();
  return true;
}

// Versiones anteriores la guardaban en el navegador: esa copia se elimina para
// que otro usuario que inicie sesión en el mismo navegador no la herede.
function iaLimpiarKeyLocal() {
  try { localStorage.removeItem(IA_STORAGE_KEY); } catch { /* nada */ }
}

// Traduce los errores de la API a mensajes claros
function iaMensajeError(status, msg) {
  const m = (msg || '').toLowerCase();
  if (status === 401) return 'La API key no es válida o fue revocada.';
  if (status === 403) return 'La key no tiene permiso para usar este modelo.';
  if (status === 429) return 'Límite de uso alcanzado. Espera un momento e intenta de nuevo.';
  if (status === 529) return 'Claude está saturado en este momento. Intenta en unos minutos.';
  if (m.includes('credit') || m.includes('balance')) return 'No hay saldo suficiente en tu cuenta de Anthropic.';
  if (m.includes('spend') || m.includes('limit'))    return 'Se alcanzó el límite de gasto configurado en la Console.';
  if (m.includes('retention'))                       return `Tu cuenta no permite usar ${IA_MODELO} (requiere retención de datos de 30 días).`;
  return `Error ${status}: ${msg || 'respuesta inesperada de la API'}`;
}

// Llamada base a la Messages API. Devuelve el JSON de la respuesta o lanza Error.
async function iaLlamar(body) {
  const key = iaGetKey();
  if (!key) throw new Error('Primero guarda tu API key en ⚙ Mis Cuentas.');

  let resp;
  try {
    resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type':      'application/json',
        'x-api-key':         key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
        // Si un filtro de seguridad rechaza la petición, la API reintenta sola
        // con otro modelo en vez de devolver una respuesta vacía.
        'anthropic-beta':    'server-side-fallback-2026-07-01',
      },
      body: JSON.stringify({ model: IA_MODELO, fallbacks: 'default', ...body }),
    });
  } catch {
    throw new Error('No se pudo conectar con la API (revisa tu internet).');
  }

  let data = null;
  try { data = await resp.json(); } catch { /* sin cuerpo JSON */ }
  if (!resp.ok) throw new Error(iaMensajeError(resp.status, data?.error?.message));
  return data;
}

// Prueba mínima: confirma que la key funciona (costo despreciable)
async function iaProbarConexion() {
  const data = await iaLlamar({
    max_tokens: 256,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: 'Responde únicamente con la palabra: OK' }],
  });
  return data;
}

// ── UI en el modal Mis Cuentas ───────────────────────────────────────────────

function iaPintarEstado(texto, tipo = '') {
  const el = document.getElementById('ia-estado');
  if (!el) return;
  el.textContent = texto;
  el.className   = 'ia-estado' + (tipo ? ' ia-estado-' + tipo : '');
}

function iaRefrescarModal() {
  const input = document.getElementById('input-ia-key');
  if (!input) return;
  const key = iaGetKey();
  input.value = '';
  input.placeholder = key ? `Guardada: ${key.slice(0, 10)}…${key.slice(-4)}` : 'sk-ant-api03-…';
  document.getElementById('btn-ia-probar').disabled = !key;
  document.getElementById('btn-ia-borrar').disabled = !key;
  iaPintarEstado(key ? 'Key guardada en tu cuenta.' : 'Sin key configurada.');
}

function initIA() {
  iaLimpiarKeyLocal();
  const input = document.getElementById('input-ia-key');
  if (!input || input._iaInit) return;
  input._iaInit = true;

  document.getElementById('btn-ia-guardar').addEventListener('click', () => {
    const key = input.value.trim();
    if (!key) { iaPintarEstado('Pega tu API key primero.', 'error'); return; }
    if (!key.startsWith('sk-ant-')) { iaPintarEstado('Eso no parece una API key de Anthropic (empieza por sk-ant-).', 'error'); return; }
    iaSetKey(key);
    iaRefrescarModal();
    iaPintarEstado('Key guardada en tu cuenta (sirve en todos tus dispositivos). Pulsa "Probar conexión".', 'ok');
  });

  document.getElementById('btn-ia-probar').addEventListener('click', async () => {
    const btn = document.getElementById('btn-ia-probar');
    btn.disabled = true;
    iaPintarEstado('Probando conexión con Claude…');
    try {
      await iaProbarConexion();
      iaPintarEstado(`✓ Conexión correcta con ${IA_MODELO}.`, 'ok');
    } catch (err) {
      iaPintarEstado('✕ ' + err.message, 'error');
    } finally {
      btn.disabled = !iaGetKey();
    }
  });

  document.getElementById('btn-ia-borrar').addEventListener('click', async () => {
    const ok = await dlgConfirm('Quitar API key', '¿Quitar la API key de tu cuenta? Dejará de funcionar en todos tus dispositivos.', 'warning', 'Quitar');
    if (!ok) return;
    iaSetKey('');
    iaRefrescarModal();
  });

  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('btn-ia-guardar').click();
  });
}

// ── Paso 3: datos que se envían a Claude ─────────────────────────────────────
// Se agrupa por MES calendario (hay varios cierres por mes). Solo períodos cerrados
// y se excluye el mes en curso (incompleto). Detalle: últimos 3 meses.
// Tendencia: últimos 6 meses, solo totales. Foto actual: ingreso + plan de créditos.

const IA_MESES_DETALLE   = 3;
const IA_MESES_TENDENCIA = 6;

function _iaRedondear(v) { return Math.round(v || 0); }

// Meses completos (cerrados, sin el mes actual) con los índices de sus períodos
function iaMesesCerrados() {
  const d     = new Date();
  const hoyKy = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  const meses = new Map();
  state.periodos.forEach((p, idx) => {
    if (!p.cerrado || p.esInicial) return;
    const { clave, anio, mes } = _claveMes(p);
    if (clave === hoyKy) return;
    if (!meses.has(clave)) meses.set(clave, { clave, nombre: _nombreMes(anio, mes), idxs: [] });
    meses.get(clave).idxs.push(idx);
  });
  return [...meses.values()].sort((a, b) => a.clave.localeCompare(b.clave));
}

function _isoLocal(d) {
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}

function iaArmarDatos() {
  const meses     = iaMesesCerrados();
  const detalle   = meses.slice(-IA_MESES_DETALLE);
  const tendencia = meses.slice(-IA_MESES_TENDENCIA);
  const ingreso   = state.ingresoMensual || 0;
  const fijosMes  = totalGastosFijosMes();

  // Valores de una cuenta en un mes
  const valoresMes = (t, m) => {
    const ultimo = m.idxs[m.idxs.length - 1];
    const pagos  = m.idxs.reduce((s, i) => s + getPagos(i, t.id), 0);
    const base   = { saldo_fin_mes: _iaRedondear(getSaldo(ultimo, t.id)), pagos: _iaRedondear(pagos) };
    if (t.tipo === 'CR') base.intereses = _iaRedondear(m.idxs.reduce((s, i) => s + getInteresCR(i, t.id), 0));
    else                 base.gastos    = _iaRedondear(m.idxs.reduce((s, i) => s + getGastos(i, t.id), 0));
    return base;
  };

  // Detalle por cuenta (se omiten cuentas sin saldo ni movimiento en el período)
  const cuentas = state.tarjetas
    .map(t => ({
      nombre: t.nombre,
      tipo:   t.tipo,
      ...(t.oculta     ? { oculta: true } : {}),
      ...(t.valorCuota ? { cuota_mensual_configurada: t.valorCuota } : {}),
      ...(t.diaPago    ? { dia_pago: t.diaPago } : {}),
      meses: detalle.map(m => ({ mes: m.nombre, ...valoresMes(t, m) })),
    }))
    .filter(c => c.meses.some(m => m.saldo_fin_mes || m.pagos || m.gastos || m.intereses));

  // Tendencia: totales por mes
  const tendenciaTot = tendencia.map(m => {
    const ultimo = m.idxs[m.idxs.length - 1];
    const tot = { mes: m.nombre, deuda_TC: 0, deuda_CR: 0, deuda_OD: 0, pagos_total: 0, gastos_TC: 0, intereses_CR: 0 };
    state.tarjetas.forEach(t => {
      tot['deuda_' + t.tipo] += getSaldo(ultimo, t.id);
      m.idxs.forEach(i => {
        tot.pagos_total += getPagos(i, t.id);
        if (t.tipo === 'TC') tot.gastos_TC    += getGastos(i, t.id);
        if (t.tipo === 'CR') tot.intereses_CR += getInteresCR(i, t.id);
      });
    });
    Object.keys(tot).forEach(k => { if (k !== 'mes') tot[k] = _iaRedondear(tot[k]); });
    tot.deuda_total = tot.deuda_TC + tot.deuda_CR + tot.deuda_OD;
    if (ingreso) {
      tot.carga_deuda_pct = +((tot.pagos_total / ingreso) * 100).toFixed(1);
      if (fijosMes) tot.compromiso_total_pct = +(((tot.pagos_total + fijosMes) / ingreso) * 100).toFixed(1);
    }
    return tot;
  });

  // Plan de créditos (foto actual)
  const plan = getPlanCreditos().map(c => ({
    credito:               c.nombre,
    saldo:                 _iaRedondear(c.saldo),
    tasa_mensual_pct:      c.tasa   !== null ? +(c.tasa   * 100).toFixed(2) : null,
    tasa_EA_pct:           c.tasaEA !== null ? +(c.tasaEA * 100).toFixed(1) : null,
    cuota:                 _iaRedondear(c.cuota),
    cuota_es_estimada:     c.cuotaFuente === 'promedio',
    ...(c.sim?.noBaja ? { alerta: 'la cuota no cubre el interés: el saldo no baja' } : {}),
    ...(c.fin ? {
      meses_restantes:     c.sim.meses,
      termina_en:          _nombreMes(c.fin.getFullYear(), c.fin.getMonth()),
      intereses_por_pagar: _iaRedondear(c.sim.intereses),
    } : {}),
  }));

  return {
    moneda:           'COP',
    fecha_analisis:   hoy(),
    ingreso_mensual:  ingreso || null,
    meses_analizados: detalle.map(m => m.nombre),
    cuentas,
    tendencia_6_meses: tendenciaTot,
    plan_creditos:    plan,
    ...(gastosFijos().length ? {
      gastos_fijos: {
        total_mensual_equivalente: _iaRedondear(fijosMes),
        ...(ingreso ? { pct_ingreso: +((fijosMes / ingreso) * 100).toFixed(1) } : {}),
        items: gastosFijos().map(g => {
          const prox = proximoPagoGasto(g);
          return {
            nombre:              g.nombre,
            valor:               _iaRedondear(g.valor),
            frecuencia:          g.frecuencia,
            tipo:                g.variable ? 'variable (promedio estimado)' : 'fijo',
            equivalente_mensual: _iaRedondear(gastoMensual(g)),
            ...(prox ? { proximo_pago: _isoLocal(prox) } : {}),
          };
        }),
      },
    } : {}),
  };
}

// ── UI del recuadro en Análisis ─────────────────────────────────────────────

function iaRenderPreview() {
  const cont = document.getElementById('ia-preview');
  if (!cont) return;

  const datos = iaArmarDatos();
  if (datos.meses_analizados.length === 0) {
    cont.innerHTML = '<p class="chart-empty">Aún no hay meses completos cerrados para analizar.</p>';
    cont.classList.remove('hidden');
    return;
  }

  const json   = JSON.stringify(datos, null, 2);
  const tokens = Math.round(json.length / 3.5); // estimado aproximado
  const aviso  = datos.meses_analizados.length < IA_MESES_DETALLE
    ? `<p class="ia-aviso">Solo hay ${datos.meses_analizados.length} mes(es) completo(s); el análisis será más limitado.</p>` : '';

  cont.innerHTML = `
    <p class="ia-meta">
      Meses: <strong>${datos.meses_analizados.join(', ')}</strong> ·
      ${datos.cuentas.length} cuentas${datos.gastos_fijos ? ` · ${datos.gastos_fijos.items.length} gastos fijos` : ''} · ~${tokens.toLocaleString('es-CO')} tokens de datos
    </p>
    ${aviso}
    <pre class="ia-json"></pre>`;
  cont.querySelector('.ia-json').textContent = json;
  cont.classList.remove('hidden');
}

function initIAAnalisis() {
  const btn = document.getElementById('btn-ia-preview');
  if (!btn || btn._iaInit) return;
  btn._iaInit = true;
  btn.addEventListener('click', () => {
    const cont = document.getElementById('ia-preview');
    if (!cont.classList.contains('hidden')) {
      cont.classList.add('hidden');
      btn.textContent = '👁 Ver datos enviados';
      return;
    }
    iaRenderPreview();
    btn.textContent = '✕ Ocultar datos enviados';
  });
}

// ── Paso 4: prompt + llamada + render ────────────────────────────────────────

// Profundidad del razonamiento: 'low' | 'medium' | 'high'.
// medium = buen análisis con costo y espera moderados.
const IA_EFFORT = 'medium';

// Precios Sonnet 5.5 (USD por millón de tokens) para mostrar el costo aproximado
const IA_PRECIO_IN  = 2;
const IA_PRECIO_OUT = 10;
// Tasa de cambio aproximada (COP por USD), solo para mostrar el costo en pesos
const IA_TRM        = 4000;

const IA_SYSTEM = `Eres un asesor de finanzas personales en Colombia. Recibes el control de deudas de una persona (JSON) y respondes con UN párrafo de diagnóstico y EXACTAMENTE 3 recomendaciones basadas en su comportamiento.

Cómo leer los datos:
- Tipos: TC = tarjeta de crédito, CR = crédito de cuota fija, OD = otras deudas.
- Agrupado por mes calendario completo; el mes en curso no se incluye.
- saldo_fin_mes = deuda al cierre del mes. pagos = lo pagado en el mes.
- TC y OD: "gastos" = aumento de la deuda en el mes (compras + intereses).
- CR: "intereses" = interés puro del mes.
- carga_deuda_pct = pagos del mes / ingreso mensual registrado.
- gastos_fijos (si existe): pagos obligatorios que NO son deudas (servicios, administración, seguros, predial…). No tienen saldo ni intereses; no los analices como deuda. equivalente_mensual reparte los pagos anuales, semestrales, etc. por mes. Los de tipo "variable" son un promedio estimado.
- compromiso_total_pct = (pagos a deudas + gastos fijos mensuales actuales) / ingreso. Indica cuánto del ingreso queda comprometido; lo que sobra es lo libre. Los gastos fijos son la configuración actual, aplicada a cada mes.

Regla principal: OBJETIVIDAD.
- Afirma solo lo que los datos muestran directamente. No supongas causas, intenciones ni de dónde sale el dinero.
- No digas que la persona paga deudas con otras deudas, que tiene ingresos ocultos, que no tiene ahorros ni que está en mora: nada de eso está en los datos.
- Un pago en $0 o un dato raro puede ser un registro incompleto: no lo trates como un hecho ni como impago.
- No repitas cifras que la persona ya ve en su tablero; usa una cifra solo cuando sea la evidencia de un comportamiento.

Párrafo (máximo 4 frases): la tendencia general de la deuda, la carga frente al ingreso (y el compromiso total con gastos fijos, si hay datos) y el comportamiento más relevante que se observa, en lenguaje claro.

Gastos fijos: tenlos en cuenta para medir cuánto margen real queda. Si un pago anual o semestral (seguro, predial) vence en los próximos 3 meses, puedes recomendar apartar dinero para él. No inventes gastos que no estén en la lista.

Recomendaciones (exactamente 3): cada una nace de un comportamiento observable en los datos (por ejemplo: una tarjeta cuyos gastos superan sus pagos varios meses seguidos, un crédito con la tasa más alta, una carga de deuda por encima del 40 %). Cada recomendación incluye:
- alerta: título corto del comportamiento a vigilar.
- evidencia: el dato concreto que lo muestra, en una frase.
- accion: qué hacer, concreto y medible (monto, tope o fecha cuando aplique), en una frase.

Estilo: habla de tú, directo, sin relleno ni regaños. Montos en formato colombiano: $1.250.000.`;

const IA_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['parrafo', 'recomendaciones'],
  properties: {
    parrafo: { type: 'string', description: 'Diagnóstico en un solo párrafo, máximo 4 frases, solo con hechos de los datos' },
    recomendaciones: {
      type: 'array',
      description: 'Exactamente 3 recomendaciones basadas en comportamientos observables',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['alerta', 'evidencia', 'accion'],
        properties: {
          alerta:    { type: 'string', description: 'Título corto del comportamiento a vigilar' },
          evidencia: { type: 'string', description: 'El dato concreto que lo muestra' },
          accion:    { type: 'string', description: 'Acción concreta y medible' },
        },
      },
    },
  },
};

async function iaAnalizar() {
  const datos = iaArmarDatos();
  if (datos.meses_analizados.length === 0) throw new Error('Aún no hay meses completos cerrados para analizar.');

  const resp = await iaLlamar({
    max_tokens: 16000,
    system: IA_SYSTEM,
    output_config: {
      effort: IA_EFFORT,
      format: { type: 'json_schema', schema: IA_SCHEMA },
    },
    messages: [{
      role: 'user',
      content: `Analiza mis finanzas de los últimos ${datos.meses_analizados.length} meses:\n\n${JSON.stringify(datos)}`,
    }],
  });

  if (resp.stop_reason === 'refusal')    throw new Error('Claude no pudo procesar la solicitud. Intenta de nuevo.');
  if (resp.stop_reason === 'max_tokens') throw new Error('La respuesta quedó incompleta. Intenta de nuevo.');

  const texto = (resp.content || []).find(b => b.type === 'text')?.text || '';
  let resultado;
  try { resultado = JSON.parse(texto); }
  catch { throw new Error('La respuesta de Claude no tiene el formato esperado.'); }

  const u     = resp.usage || {};
  const costo = ((u.input_tokens || 0) * IA_PRECIO_IN + (u.output_tokens || 0) * IA_PRECIO_OUT) / 1e6;

  return {
    resultado,
    meta: {
      fecha:  hoy(),
      meses:  datos.meses_analizados,
      modelo: resp.model || IA_MODELO,
      costo_usd: +costo.toFixed(4),
    },
  };
}

function _iaEsc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function iaRenderResultado({ resultado: r, meta }) {
  const cont = document.getElementById('ia-resultado');
  if (!cont) return;

  // Compatibilidad: análisis guardados con el formato anterior
  const parrafo = r.parrafo || r.diagnostico || r.resumen || '';
  const recs    = (r.recomendaciones || []).slice(0, 3);

  cont.innerHTML = `
    <p class="ia-resumen">${_iaEsc(parrafo)}</p>
    <div class="ia-recs3">
      ${recs.map((x, i) => `
        <div class="ia-rec3">
          <div class="ia-rec3-head"><span class="ia-rec-num">${i + 1}</span>${_iaEsc(x.alerta || x.titulo)}</div>
          ${x.evidencia ? `<div class="ia-rec3-evid">${_iaEsc(x.evidencia)}</div>` : ''}
          <div class="ia-rec3-accion">→ ${_iaEsc(x.accion || x.detalle)}</div>
        </div>`).join('')}
    </div>
    <p class="ia-pie">${_iaEsc(meta.meses.join(', '))} · ${_iaEsc(meta.modelo)} · generado ${_iaEsc(meta.fecha)} · costo aprox. USD $${meta.costo_usd.toFixed(3)} (≈ ${formatCOP(Math.round(meta.costo_usd * IA_TRM))})</p>`;
  cont.classList.remove('hidden');
}

function initIAAnalizar() {
  const btn = document.getElementById('btn-ia-analizar');
  if (!btn || btn._iaInit) return;
  btn._iaInit = true;

  btn.addEventListener('click', async () => {
    const cont = document.getElementById('ia-resultado');
    btn.disabled = true;
    const txtOriginal = btn.textContent;
    btn.textContent = '⏳ Analizando…';
    cont.innerHTML = '<p class="ia-cargando">Claude está analizando tus últimos 3 meses. Puede tardar hasta 1–2 minutos…</p>';
    cont.classList.remove('hidden');
    try {
      iaRenderResultado(await iaAnalizar());
    } catch (err) {
      cont.innerHTML = `<p class="ia-error">✕ ${_iaEsc(err.message)}</p>`;
    } finally {
      btn.disabled = false;
      btn.textContent = txtOriginal;
    }
  });
}
