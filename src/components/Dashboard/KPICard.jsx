export default function KPICard({ label, value, delta, deltaType = 'pos', trend = null }) {
  return (
    <div className="bg-[#2f2f2f] border border-[#4c4c4c] rounded-lg p-4">
      <p className="text-xs font-medium text-[#b3b3b3] uppercase tracking-wider">{label}</p>

      <p className="text-2xl font-bold text-white mt-2">
        {typeof value === 'number' ? value.toLocaleString('pt-BR') : value}
      </p>

      {delta && (
        <div className="flex items-center gap-1 mt-2 text-xs">
          <span className={deltaType === 'pos' ? 'text-white' : 'text-[#d1d1d1]'}>
            {deltaType === 'pos' ? '↑' : '↓'} {Math.abs(delta)}%
          </span>
          <span className="text-[#b3b3b3]">vs mês anterior</span>
        </div>
      )}
    </div>
  )
}
