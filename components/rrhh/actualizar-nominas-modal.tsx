'use client'

import { useEffect, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  previsualizarActualizacionNominas,
  aplicarActualizacionNominas,
  type ActualizacionNomina,
} from '@/app/actions/nomina-actualizar'
import { Button } from '@/components/ui/button'
import { formatCurrency } from '@/lib/utils'

/**
 * Muestra qué se sumaría a cada nómina ya hecha del mes (horas extras aprobadas después,
 * cambios de ficha) y la actualiza recién cuando se confirma. Cada empleado se puede destildar.
 */
export function ActualizarNominasModal({ mes, onClose }: { mes: string; onClose: () => void }) {
  const router = useRouter()
  const [filas, setFilas] = useState<ActualizacionNomina[] | null>(null)
  const [elegidas, setElegidas] = useState<Set<string>>(new Set())
  const [resultado, setResultado] = useState<{ actualizadas: number; errores: string[] } | null>(null)
  const [isPending, startTransition] = useTransition()

  useEffect(() => {
    previsualizarActualizacionNominas(mes).then((f) => {
      setFilas(f)
      setElegidas(new Set(f.filter((x) => !x.bloqueo).map((x) => x.nominaId)))
    })
  }, [mes])

  function confirmar() {
    if (!filas) return
    const confirmadas = filas
      .filter((f) => elegidas.has(f.nominaId))
      .map((f) => ({ nominaId: f.nominaId, netoEsperado: f.netoDespues }))
    startTransition(async () => {
      const r = await aplicarActualizacionNominas(mes, confirmadas)
      setResultado(r)
      router.refresh()
    })
  }

  if (resultado) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-fg">
          {resultado.actualizadas === 1 ? 'Se actualizó 1 nómina.' : `Se actualizaron ${resultado.actualizadas} nóminas.`}
        </p>
        {resultado.errores.length > 0 && (
          <ul className="text-sm text-red-700 list-disc pl-5 space-y-1">
            {resultado.errores.map((e, i) => <li key={i}>{e}</li>)}
          </ul>
        )}
        <div className="flex justify-end">
          <Button onClick={onClose}>Listo</Button>
        </div>
      </div>
    )
  }

  if (!filas) return <p className="text-sm text-fg-muted">Buscando qué cambió…</p>

  if (filas.length === 0) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-fg">
          Las nóminas sin pagar del mes ya están al día: no hay horas extras aprobadas afuera ni cambios en las fichas.
        </p>
        <div className="flex justify-end">
          <Button variant="secondary" onClick={onClose}>Cerrar</Button>
        </div>
      </div>
    )
  }

  const totalDif = filas
    .filter((f) => elegidas.has(f.nominaId))
    .reduce((s, f) => s + (f.netoDespues - f.netoAntes), 0)

  return (
    <div className="space-y-4">
      <p className="text-sm text-fg-muted">
        Esto es lo que se sumaría a las nóminas ya hechas. Las pagadas no se tocan. Destildá la que no quieras actualizar.
      </p>

      <div className="space-y-3 max-h-[60vh] overflow-y-auto">
        {filas.map((f) => {
          const on = elegidas.has(f.nominaId)
          return (
            <label
              key={f.nominaId}
              className={`block border rounded-lg p-3 ${f.bloqueo ? 'border-border opacity-70' : on ? 'border-primary' : 'border-border'}`}
            >
              <div className="flex items-start gap-3">
                <input
                  type="checkbox"
                  className="mt-1"
                  disabled={!!f.bloqueo}
                  checked={on}
                  onChange={(e) => {
                    const s = new Set(elegidas)
                    if (e.target.checked) s.add(f.nominaId)
                    else s.delete(f.nominaId)
                    setElegidas(s)
                  }}
                />
                <div className="flex-1 min-w-0">
                  <div className="flex justify-between gap-3">
                    <span className="font-semibold text-fg">{f.empleado}</span>
                    <span className="text-sm whitespace-nowrap">
                      {formatCurrency(f.netoAntes)} → <b>{formatCurrency(f.netoDespues)}</b>
                      <span className="text-green-700 ml-2">+{formatCurrency(f.netoDespues - f.netoAntes)}</span>
                    </span>
                  </div>
                  <ul className="text-sm text-fg-muted mt-1 space-y-0.5">
                    {f.cambios.map((c, i) => (
                      <li key={i}>{c.concepto}: {c.antes} → {c.despues}</li>
                    ))}
                  </ul>
                  {f.bloqueo && <p className="text-sm text-amber-700 mt-1">{f.bloqueo}</p>}
                </div>
              </div>
            </label>
          )
        })}
      </div>

      <div className="flex items-center justify-between gap-3 pt-2 border-t border-border">
        <span className="text-sm text-fg">
          {elegidas.size} {elegidas.size === 1 ? 'nómina' : 'nóminas'} · neto {totalDif >= 0 ? '+' : ''}{formatCurrency(totalDif)}
        </span>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={onClose} disabled={isPending}>Cancelar</Button>
          <Button onClick={confirmar} disabled={isPending || elegidas.size === 0}>
            {isPending ? 'Actualizando…' : 'Confirmar y actualizar'}
          </Button>
        </div>
      </div>
    </div>
  )
}
