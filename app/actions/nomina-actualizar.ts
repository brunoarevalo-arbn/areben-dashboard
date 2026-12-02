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

async function armar(mes: string) {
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

  for (const n of nominas ?? []) {
    const emp = n.empleado
    if (!emp || n.estado === 'PAGADO') continue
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
    if (!esBlanco) {
      if (Math.abs(Number(emp.sueldo_basico) - basico) > 0.009) {
        cambios.push({ concepto: 'Básico (ficha)', antes: pesos(basico), despues: pesos(Number(emp.sueldo_basico)) })
        basico = Number(emp.sueldo_basico)
      }
      if (Math.abs(Number(emp.monto_comidas ?? 0) - comida) > 0.009) {
        cambios.push({ concepto: 'Comida (ficha)', antes: pesos(comida), despues: pesos(Number(emp.monto_comidas ?? 0)) })
        comida = Number(emp.monto_comidas ?? 0)
      }
    }
    if (Number(emp.valor_hora) > 0 && Math.abs(Number(emp.valor_hora) - valorHora) > 0.009) {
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
  return salida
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
