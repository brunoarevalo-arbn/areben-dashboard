'use server'

/**
 * «Actualizar nóminas» (Bruno, 2-dic-2026): con las nóminas del mes ya hechas, traer lo que
 * apareció DESPUÉS —horas extras aprobadas que todavía no entraron, o un cambio en la ficha
 * (básico, valor hora, comida)— sin borrar y rehacer la nómina.
 *
 * Dos pasos: `previsualizar` dice qué se sumaría a cada una y cuánto da el neto nuevo; Bruno
 * confirma; `aplicar` guarda cada una por `updateNomina`, el MISMO camino que «Editar»
 * (adelantos, gasto pendiente, provisión de aguinaldo, vínculo de las horas). Acá ⛔ se escribe
 * nada por otro lado: el neto lo calcula el núcleo, la vista previa sólo lo anticipa con el
 * mismo motor (`lib/calc/nomina.ts`).
 */

import { createClient, requireUser } from '@/lib/supabase/server'
import { calcularNomina as calcNominaPuro, type AporteConfig } from '@/lib/calc/nomina'
import { formatHoras } from '@/lib/horas'
import { formatMonth } from '@/lib/utils'
import { updateNomina } from './rrhh'

export interface CambioNomina {
  concepto: string
  antes: string
  despues: string
}

export interface ActualizacionNomina {
  nominaId: string
  empleado: string
  netoAntes: number
  netoDespues: number
  cambios: CambioNomina[]
  /** Si no se puede actualizar sola, por qué (se edita a mano). */
  bloqueo: string | null
}

type Linea = { id: string | null; cantidad: number; porcentaje: number }

const r2 = (n: number) => Math.round(n * 100) / 100
const pesos = (n: number) => '$' + r2(n).toLocaleString('es-AR', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
const hs = (n: number) => formatHoras(n)

async function armar(mes: string, opts: { empleadoIds?: string[]; soloHoras?: boolean } = {}) {
  const supabase = await createClient()
  const desde = `${mes}-01`
  const f = new Date(desde + 'T00:00:00')
  const hasta = new Date(f.getFullYear(), f.getMonth() + 1, 0).toISOString().split('T')[0]

  const [{ data: nominas }, { data: horas }, { data: aportes }] = await Promise.all([
    supabase.from('nomina_mensual').select('*, empleado:empleados(*)').eq('mes', mes),
    supabase.from('horas_extras_registros')
      .select('id, empleado_id, cantidad, porcentaje, incluido_en_nomina_id')
      .eq('estado', 'APROBADA').gte('fecha', desde).lte('fecha', hasta),
    supabase.from('configuracion_aportes').select('*').eq('activo', true),
  ])

  const salida: { vista: ActualizacionNomina; form: FormData | null }[] = []
  const pagadas: string[] = []

  for (const n of nominas ?? []) {
    const emp = n.empleado
    if (opts.empleadoIds && !opts.empleadoIds.includes(n.empleado_id)) continue
    if (!emp) continue
    if (n.estado === 'PAGADO') { pagadas.push(n.empleado_id); continue }
    const esBlanco = emp.tipo_empleado === 'BLANCO'
    const nombre = `${emp.apellido}, ${String(emp.nombre).trim()}`

    const deEmp = (horas ?? []).filter((h) => h.empleado_id === n.empleado_id)
    const vinculadas: Linea[] = deEmp.filter((h) => h.incluido_en_nomina_id === n.id)
      .map((h) => ({ id: h.id, cantidad: Number(h.cantidad), porcentaje: Number(h.porcentaje) }))
    const nuevas: Linea[] = deEmp.filter((h) => !h.incluido_en_nomina_id)
      .map((h) => ({ id: h.id, cantidad: Number(h.cantidad), porcentaje: Number(h.porcentaje) }))

    const cambios: CambioNomina[] = []
    let bloqueo: string | null = null

    // Las horas que la nómina ya tiene tienen que ser EXACTAMENTE sus registros vinculados: si no,
    // re-guardarla con las líneas de la base cambiaría algo que Bruno puso a mano.
    const sumaVinc = vinculadas.reduce((s, l) => s + l.cantidad, 0)
    if (nuevas.length && Math.abs(sumaVinc - Number(n.horas_extras)) > 0.001) {
      bloqueo = `La nómina dice ${hs(Number(n.horas_extras))} de extras y sus registros suman ${hs(sumaVinc)}: actualizala con «Editar».`
    }

    const lineas = [...vinculadas, ...nuevas]
    const totalHs = lineas.reduce((s, l) => s + l.cantidad, 0)
    const pctProm = totalHs > 0 ? r2(lineas.reduce((s, l) => s + l.cantidad * l.porcentaje, 0) / totalHs) : Number(n.porcentaje_extras)

    // Ficha: sólo en NEGRO se compara el básico (en BLANCO la nómina guarda el recibo oficial).
    let basico = Number(n.sueldo_basico)
    let valorHora = Number(n.valor_hora)
    let comida = Number(n.comida)
    if (!esBlanco && !opts.soloHoras) {
      if (Math.abs(Number(emp.sueldo_basico) - basico) > 0.009) {
        cambios.push({ concepto: 'Básico (ficha)', antes: pesos(basico), despues: pesos(Number(emp.sueldo_basico)) })
        basico = Number(emp.sueldo_basico)
      }
      if (Math.abs(Number(emp.monto_comidas ?? 0) - comida) > 0.009) {
        cambios.push({ concepto: 'Comida (ficha)', antes: pesos(comida), despues: pesos(Number(emp.monto_comidas ?? 0)) })
        comida = Number(emp.monto_comidas ?? 0)
      }
    }
    if (!opts.soloHoras && Number(emp.valor_hora) > 0 && Math.abs(Number(emp.valor_hora) - valorHora) > 0.009) {
      cambios.push({ concepto: 'Valor hora (ficha)', antes: pesos(valorHora), despues: pesos(Number(emp.valor_hora)) })
      valorHora = Number(emp.valor_hora)
    }

    if (nuevas.length) {
      const porPct = new Map<number, number>()
      for (const l of nuevas) porPct.set(l.porcentaje, (porPct.get(l.porcentaje) ?? 0) + l.cantidad)
      const detalle = [...porPct].map(([pct, cant]) => `${hs(cant)} al ${pct}%`).join(' + ')
      cambios.push({ concepto: 'Horas extras aprobadas', antes: hs(Number(n.horas_extras)), despues: `${hs(totalHs)} (suma ${detalle})` })
    }

    if (!cambios.length) continue

    const calc = calcNominaPuro({
      esBlanco,
      sueldoBasico: basico,
      montoReciboOficial: Number(n.monto_recibo_oficial ?? 0),
      horasTrabajadas: Number(n.horas_trabajadas),
      valorHora,
      horasExtras: totalHs,
      porcentajeExtras: pctProm,
      comida,
      asistenciaCompleta: !!n.asistencia_completa,
      presentismoPctEmpleado: Number(emp.presentismo_pct ?? 0),
      aguinaldoPagadoDeCaja: Number(n.aguinaldo_pagado_de_caja ?? 0),
      aguinaldoDirecto: Number(n.aguinaldo_directo ?? 0),
      adicionalNoRegistrado: Number(n.adicional_no_registrado ?? 0),
      ausenciasHoras: Number(n.ausencias_horas ?? 0),
      bonoMonto: Number(n.bono_monto ?? 0),
      descuentoOtroMonto: Number(n.descuento_otro_monto ?? 0),
      correspondeAguinaldo: !!emp.corresponde_aguinaldo,
      porcentajeAguinaldo: Number(emp.porcentaje_aguinaldo ?? 0),
      aportes: (aportes ?? []) as AporteConfig[],
    })

    let form: FormData | null = null
    if (!bloqueo) {
      form = new FormData()
      const set = (k: string, v: unknown) => form!.set(k, v == null ? '' : String(v))
      set('empleado_id', n.empleado_id)
      set('mes', n.mes)
      set('sueldo_basico', basico)
      set('horas_trabajadas', n.horas_trabajadas)
      set('valor_hora', valorHora)
      set('horas_extras', totalHs)
      set('porcentaje_extras', pctProm)
      set('extras_lineas', JSON.stringify(lineas))
      set('comida', comida)
      set('aguinaldo', n.aguinaldo ?? 0)
      set('asistencia_completa', n.asistencia_completa ? 'true' : 'false')
      set('aguinaldo_directo', n.aguinaldo_directo ?? 0)
      set('monto_recibo_oficial', n.monto_recibo_oficial ?? 0)
      set('adicional_no_registrado', n.adicional_no_registrado ?? 0)
      set('aguinaldo_pagado_de_caja', n.aguinaldo_pagado_de_caja ?? 0)
      set('ausencias_horas', n.ausencias_horas ?? 0)
      set('ausencias_motivo', n.ausencias_motivo)
      set('bono_monto', n.bono_monto ?? 0)
      set('bono_concepto', n.bono_concepto)
      set('bono_descripcion', n.bono_descripcion)
      set('descuento_otro_monto', n.descuento_otro_monto ?? 0)
      set('descuento_otro_concepto', n.descuento_otro_concepto)
      set('descuento_otro_descripcion', n.descuento_otro_descripcion)
      set('fecha_programada_pago', n.fecha_programada_pago)
      set('notas', n.notas)
    }

    salida.push({
      vista: { nominaId: n.id, empleado: nombre, netoAntes: Number(n.neto), netoDespues: calc.neto, cambios, bloqueo },
      form,
    })
  }

  salida.sort((a, b) => a.vista.empleado.localeCompare(b.vista.empleado))
  return Object.assign(salida, { pagadas, nominasEmpleados: new Set((nominas ?? []).map((n) => n.empleado_id as string)) })
}

export async function previsualizarActualizacionNominas(mes: string): Promise<ActualizacionNomina[]> {
  await requireUser()
  return (await armar(mes)).map((s) => s.vista)
}

/**
 * Re-arma la vista previa en el servidor (⛔ confía en lo que mandó la pantalla) y aplica sólo
 * las nóminas confirmadas. Si algo cambió entre la vista previa y el clic, el neto esperado no
 * coincide y esa nómina ⛔ se toca: se avisa para volver a mirar.
 */
export async function aplicarActualizacionNominas(
  mes: string,
  confirmadas: { nominaId: string; netoEsperado: number }[],
): Promise<{ actualizadas: number; errores: string[] }> {
  await requireUser()
  const plan = await armar(mes)
  const errores: string[] = []
  let actualizadas = 0
  for (const c of confirmadas) {
    const p = plan.find((x) => x.vista.nominaId === c.nominaId)
    if (!p || !p.form) { errores.push(`${p?.vista.empleado ?? c.nominaId}: ya no hay nada para actualizar`); continue }
    if (Math.abs(p.vista.netoDespues - c.netoEsperado) > 0.009) {
      errores.push(`${p.vista.empleado}: algo cambió mientras mirabas (el neto ahora daría ${pesos(p.vista.netoDespues)}). Volvé a abrir «Actualizar».`)
      continue
    }
    const err = await updateNomina(c.nominaId, null, p.form)
    if (err) errores.push(`${p.vista.empleado}: ${err}`)
    else actualizadas++
  }
  return { actualizadas, errores }
}

/**
 * Al APROBAR horas extras (Bruno, 2-dic: «está desconectado autorizar horas extras con la
 * nómina»): si el mes de esas horas ya tiene nómina sin pagar, se le suman en el momento, por el
 * mismo `updateNomina`. Sólo horas: un cambio de ficha ⛔ viaja colgado de una aprobación.
 * Si la nómina ya está pagada, las horas quedan aprobadas afuera y se avisa.
 */
export async function sumarHorasAprobadasANominas(ids: string[]): Promise<string[]> {
  await requireUser()
  if (!ids.length) return []
  const supabase = await createClient()
  const { data: regs } = await supabase.from('horas_extras_registros')
    .select('empleado_id, fecha').in('id', ids).eq('estado', 'APROBADA').is('incluido_en_nomina_id', null)
  const porMes = new Map<string, Set<string>>()
  for (const r of regs ?? []) {
    const mes = String(r.fecha).slice(0, 7)
    if (!porMes.has(mes)) porMes.set(mes, new Set())
    porMes.get(mes)!.add(r.empleado_id as string)
  }

  const avisos: string[] = []
  for (const [mes, emps] of porMes) {
    const plan = await armar(mes, { empleadoIds: [...emps], soloHoras: true })
    for (const p of plan) {
      if (!p.form) { avisos.push(`${p.vista.empleado}: ${p.vista.bloqueo}`); continue }
      const err = await updateNomina(p.vista.nominaId, null, p.form)
      if (err) avisos.push(`${p.vista.empleado}: no se pudo sumar a la nómina (${err}). Probá con «Actualizar nóminas».`)
      else avisos.push(`Se sumó a la nómina de ${p.vista.empleado} (${formatMonth(mes)}): neto ${pesos(p.vista.netoAntes)} → ${pesos(p.vista.netoDespues)}.`)
    }
    if (plan.pagadas.length) {
      const { data: e } = await supabase.from('empleados').select('nombre, apellido').in('id', plan.pagadas)
      for (const x of e ?? []) {
        avisos.push(`${x.apellido}, ${String(x.nombre).trim()}: la nómina de ${formatMonth(mes)} ya está pagada, las horas quedan aprobadas pero afuera.`)
      }
    }
  }
  return avisos
}
