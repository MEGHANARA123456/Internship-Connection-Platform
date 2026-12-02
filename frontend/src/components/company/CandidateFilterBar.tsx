import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, Search, SlidersHorizontal, X } from 'lucide-react'

export interface CandidateFilterOption {
  label: string
  value: string
}

interface CandidateFilterBarProps {
  search: string
  onSearchChange: (value: string) => void
  internshipId: string
  internshipOptions: CandidateFilterOption[]
  onInternshipChange: (value: string) => void
  applicantType: string
  onApplicantTypeChange: (value: string) => void
  skills: string
  onSkillsChange: (value: string) => void
  education: string
  onEducationChange: (value: string) => void
  sort: string
  sortOptions: CandidateFilterOption[]
  onSortChange: (value: string) => void
  status?: string
  statusOptions?: CandidateFilterOption[]
  onStatusChange?: (value: string) => void
  loading: boolean
  noResults: boolean
  onClearAll: () => void
  onRemoveFilter: (key: string) => void
}

interface MenuPosition {
  top: number
  left: number
  width: number
}

const applicantTypeOptions: CandidateFilterOption[] = [
  { label: 'All applicants', value: '' },
  { label: 'Verified skill', value: 'verified_skill' },
  { label: 'Shortlisted', value: 'shortlisted' },
  { label: 'High match (70%+)', value: 'high_match' },
  { label: 'Not reviewed (Applied)', value: 'not_reviewed' },
]

function PortalSelect({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string
  label: string
  value: string
  options: CandidateFilterOption[]
  onChange: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(Math.max(0, options.findIndex((option) => option.value === value)))
  const [position, setPosition] = useState<MenuPosition | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const listboxId = `${id}-options`
  const selectedIndex = options.findIndex((option) => option.value === value)
  const selected = options[selectedIndex]

  const openMenu = () => {
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    const width = Math.min(Math.max(rect.width, 280), window.innerWidth - 16)
    const left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8)
    const maxHeight = Math.min(320, window.innerHeight - 24)
    const top = rect.bottom + maxHeight > window.innerHeight
      ? Math.max(8, rect.top - maxHeight)
      : rect.bottom + 4
    setPosition({ top, left, width })
    setActiveIndex(Math.max(0, selectedIndex))
    setOpen(true)
  }

  useEffect(() => {
    if (!open) return
    const closeOnOutsideClick = (event: PointerEvent) => {
      const target = event.target
      if (
        target instanceof Node
        && !triggerRef.current?.contains(target)
        && !menuRef.current?.contains(target)
      ) {
        setOpen(false)
      }
    }
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', closeOnOutsideClick)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  const chooseActive = () => {
    const option = options[activeIndex]
    if (!option) return
    onChange(option.value)
    setOpen(false)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!open) openMenu()
      else setActiveIndex((index) => (index + 1) % options.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) openMenu()
      else setActiveIndex((index) => (index - 1 + options.length) % options.length)
    } else if (event.key === 'Home' && open) {
      event.preventDefault()
      setActiveIndex(0)
    } else if (event.key === 'End' && open) {
      event.preventDefault()
      setActiveIndex(options.length - 1)
    } else if ((event.key === 'Enter' || event.key === ' ') && open) {
      event.preventDefault()
      chooseActive()
    } else if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
    }
  }

  return (
    <>
      <div className="space-y-1.5">
        <label htmlFor={id} className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
          {label}
        </label>
        <button
          ref={triggerRef}
          id={id}
          type="button"
          role="combobox"
          aria-label={label}
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={listboxId}
          aria-activedescendant={open ? `${listboxId}-${activeIndex}` : undefined}
          onClick={() => open ? setOpen(false) : openMenu()}
          onKeyDown={handleKeyDown}
          className="flex min-h-10 w-full items-center justify-between gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-left text-sm text-slate-800 hover:border-indigo-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
        >
          <span className="min-w-0 whitespace-normal break-words">
            {selected?.label ?? options[0]?.label}
          </span>
          <ChevronDown className={`h-4 w-4 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
        </button>
      </div>
      {open && position && createPortal(
        <div
          ref={menuRef}
          id={listboxId}
          role="listbox"
          aria-label={label}
          data-candidate-filter-menu
          className="fixed z-[1100] max-h-80 overflow-y-auto rounded-lg border border-slate-200 bg-white p-1 shadow-2xl dark:border-slate-700 dark:bg-slate-900"
          style={{ top: position.top, left: position.left, width: position.width }}
        >
          {options.map((option, index) => (
            <button
              key={option.value}
              id={`${listboxId}-${index}`}
              type="button"
              role="option"
              aria-selected={value === option.value}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => {
                onChange(option.value)
                setOpen(false)
              }}
              className={`flex min-h-10 w-full items-start justify-between gap-2 rounded-md px-3 py-2 text-left text-sm text-slate-700 hover:bg-indigo-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-slate-200 dark:hover:bg-slate-800 ${activeIndex === index ? 'bg-indigo-50 dark:bg-slate-800' : ''}`}
            >
              <span className="min-w-0 whitespace-normal break-words">{option.label}</span>
              {value === option.value && <Check className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </>
  )
}

export function CandidateFilterBar({
  search,
  onSearchChange,
  internshipId,
  internshipOptions,
  onInternshipChange,
  applicantType,
  onApplicantTypeChange,
  skills,
  onSkillsChange,
  education,
  onEducationChange,
  sort,
  sortOptions,
  onSortChange,
  status = '',
  statusOptions,
  onStatusChange,
  loading,
  noResults,
  onClearAll,
  onRemoveFilter,
}: CandidateFilterBarProps) {
  const instanceId = useId()
  const [open, setOpen] = useState(false)
  const [mobile, setMobile] = useState(false)
  const [panelPosition, setPanelPosition] = useState<MenuPosition>({ top: 0, left: 0, width: 440 })
  const buttonRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const activeFilters = [
    { key: 'search', label: search.trim() ? `Search: ${search.trim()}` : '' },
    { key: 'internship', label: internshipId ? `Internship: ${internshipOptions.find((option) => option.value === internshipId)?.label ?? `#${internshipId}`}` : '' },
    { key: 'applicant_filter', label: applicantType ? `Applicant type: ${applicantTypeOptions.find((option) => option.value === applicantType)?.label ?? applicantType}` : '' },
    { key: 'skills', label: skills.trim() ? `Skills: ${skills.trim()}` : '' },
    { key: 'education', label: education.trim() ? `Education: ${education.trim()}` : '' },
    { key: 'sort', label: sort && sort !== 'newest' ? `Sort: ${sortOptions.find((option) => option.value === sort)?.label ?? sort}` : '' },
    { key: 'status', label: status && statusOptions ? `Status: ${statusOptions.find((option) => option.value === status)?.label ?? status}` : '' },
  ].filter((filter) => filter.label)
  const activeFilterCount = [
    internshipId,
    applicantType,
    skills.trim(),
    education.trim(),
    sort && sort !== 'newest' ? sort : '',
    status && statusOptions ? status : '',
  ].filter(Boolean).length

  const placePanel = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect()
    if (!rect) return
    const isMobile = window.matchMedia?.('(max-width: 767px)').matches ?? window.innerWidth < 768
    setMobile(isMobile)
    if (isMobile) {
      setPanelPosition({ top: 0, left: 0, width: window.innerWidth })
      return
    }
    const width = Math.min(440, window.innerWidth - 24)
    const maxHeight = window.innerHeight * 0.85
    setPanelPosition({
      top: rect.bottom + maxHeight > window.innerHeight - 8
        ? Math.max(8, rect.top - maxHeight - 8)
        : rect.bottom + 8,
      left: Math.min(Math.max(12, rect.right - width), window.innerWidth - width - 12),
      width,
    })
  }, [])

  const togglePanel = () => {
    if (open) {
      setOpen(false)
      return
    }
    placePanel()
    setOpen(true)
  }

  useEffect(() => {
    if (!open) return
    const closeOnOutsideClick = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element) || target.closest('[data-candidate-filter-menu]')) return
      if (
        !panelRef.current?.contains(target)
        && !buttonRef.current?.contains(target)
      ) {
        setOpen(false)
      }
    }
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('[data-candidate-filter-menu]')) {
        setOpen(false)
      }
    }
    const reposition = () => placePanel()
    document.addEventListener('pointerdown', closeOnOutsideClick)
    document.addEventListener('keydown', closeOnEscape)
    window.addEventListener('resize', reposition)
    window.addEventListener('scroll', reposition, true)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick)
      document.removeEventListener('keydown', closeOnEscape)
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
    }
  }, [open, placePanel])

  return (
    <div role="group" aria-label="Candidate filters" className="w-full space-y-3 xl:max-w-[720px]">
      <div className="flex flex-col gap-2 sm:flex-row">
        <label className="relative min-w-0 flex-1">
          <span className="sr-only">Search candidates</span>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search candidates"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="Search name, university, skills, internship"
            className="h-10 w-full rounded-lg border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm text-slate-800 placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          />
        </label>
        <button
          ref={buttonRef}
          type="button"
          aria-expanded={open}
          aria-controls={`${instanceId}-panel`}
          onClick={togglePanel}
          className="inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-700 hover:border-indigo-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
        >
          <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
          Filters
          <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-indigo-100 px-1.5 py-0.5 text-xs text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200">
            {activeFilterCount}
          </span>
        </button>
      </div>

      {activeFilters.length > 0 && (
        <div aria-label="Active filters" className="flex flex-wrap items-center gap-2">
          {activeFilters.map((filter) => (
            <button
              key={filter.key}
              type="button"
              aria-label={`Remove ${filter.label}`}
              onClick={() => onRemoveFilter(filter.key)}
              className="inline-flex max-w-full items-center gap-1 rounded-full bg-indigo-50 px-3 py-1 text-xs font-medium text-indigo-800 hover:bg-indigo-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:bg-indigo-950/60 dark:text-indigo-200 dark:hover:bg-indigo-900"
            >
              <span className="whitespace-normal break-words">{filter.label}</span>
              <X className="h-3 w-3 shrink-0" aria-hidden="true" />
            </button>
          ))}
          <button
            type="button"
            onClick={onClearAll}
            className="px-2 py-1 text-xs font-semibold text-indigo-700 underline hover:text-indigo-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-indigo-300 dark:hover:text-indigo-100"
          >
            Clear all
          </button>
        </div>
      )}

      {loading && <p role="status" className="text-xs text-slate-500 dark:text-slate-400">Loading candidates…</p>}
      {!loading && noResults && activeFilters.length > 0 && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
          <span>No candidates match these filters.</span>
          <button type="button" onClick={onClearAll} className="font-semibold text-indigo-700 underline dark:text-indigo-300">
            Clear all
          </button>
        </div>
      )}

      {open && createPortal(
        <>
          {mobile && (
            <button
              type="button"
              aria-label="Close candidate filters"
              onClick={() => setOpen(false)}
              className="fixed inset-0 z-[999] bg-slate-950/40 md:hidden"
            />
          )}
          <section
            ref={panelRef}
            id={`${instanceId}-panel`}
            role="dialog"
            aria-modal={mobile || undefined}
            aria-label="Candidate filters"
            className="fixed z-[1000] max-h-[85dvh] overflow-y-auto rounded-t-2xl border border-slate-200 bg-white p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl dark:border-slate-700 dark:bg-slate-900 md:rounded-xl"
            style={mobile
              ? { insetInline: 0, bottom: 0, top: 'auto', width: '100%' }
              : { top: panelPosition.top, left: panelPosition.left, width: panelPosition.width }}
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 className="font-semibold text-slate-900 dark:text-white">Filters</h2>
              <button
                type="button"
                aria-label="Close filters"
                onClick={() => setOpen(false)}
                className="rounded-md p-1 text-slate-500 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <PortalSelect
                id={`${instanceId}-internship`}
                label="Internship"
                value={internshipId}
                options={[
                  { label: 'All internships', value: '' },
                  ...internshipOptions,
                ]}
                onChange={onInternshipChange}
              />
              <PortalSelect
                id={`${instanceId}-applicant-type`}
                label="Applicant type"
                value={applicantType}
                options={applicantTypeOptions}
                onChange={onApplicantTypeChange}
              />
              <label className="space-y-1.5">
                <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300">Skills</span>
                <input
                  aria-label="Filter by skills"
                  value={skills}
                  onChange={(event) => onSkillsChange(event.target.value)}
                  className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </label>
              <label className="space-y-1.5">
                <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300">Education</span>
                <input
                  aria-label="Filter by education"
                  value={education}
                  onChange={(event) => onEducationChange(event.target.value)}
                  className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </label>
              <PortalSelect
                id={`${instanceId}-sort`}
                label="Sort by"
                value={sort}
                options={sortOptions}
                onChange={onSortChange}
              />
              {statusOptions && onStatusChange && (
                <PortalSelect
                  id={`${instanceId}-status`}
                  label="Status"
                  value={status}
                  options={[
                    { label: 'All statuses', value: '' },
                    ...statusOptions,
                  ]}
                  onChange={onStatusChange}
                />
              )}
            </div>
          </section>
        </>,
        document.body,
      )}
    </div>
  )
}
