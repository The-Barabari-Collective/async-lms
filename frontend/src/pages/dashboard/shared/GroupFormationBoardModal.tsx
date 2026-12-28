import { useEffect, useMemo, useState } from 'react';
import { Crown, GripVertical, Plus, Search, Trash2, Users, X, Shuffle } from 'lucide-react';
import toast from 'react-hot-toast';

export interface GroupStudent {
  id: string;
  name: string;
  email: string;
  college_id?: string | null;
  college_name?: string | null;
  grad_year?: string | null;
}

export interface DraftGroupCard {
  id: string;
  name: string;
  leaderId: string | null;
  statementId: string | null;
  college_id?: string | null;
  college_name?: string | null;
  grad_year?: string | null;
  students: GroupStudent[];
}

export function getStudentCohortKey(s: Pick<GroupStudent, 'college_id' | 'college_name' | 'grad_year'>): string {
  return `${s.college_id || s.college_name || 'none'}::${s.grad_year || 'N/A'}`;
}

export function getGroupCohortKey(g: DraftGroupCard): string | null {
  if (g.students.length > 0) return getStudentCohortKey(g.students[0]);
  if (g.college_id || g.college_name || g.grad_year) {
    return `${g.college_id || g.college_name || 'none'}::${g.grad_year || 'N/A'}`;
  }
  return null;
}

export interface StatementOption {
  id: string;
  title: string;
}

interface GroupFormationBoardModalProps {
  isOpen: boolean;
  onClose: () => void;
  groups: DraftGroupCard[];
  allStudents: GroupStudent[];
  groupSize: number;
  showStatementSelector: boolean;
  statements: StatementOption[];
  onChangeGroups: (next: DraftGroupCard[]) => void;
  onResplit: (size: number) => void;
}

export function splitStudentsIntoGroups(
  students: GroupStudent[],
  size: number,
  statements: StatementOption[] = [],
  autoAssignStatements = false,
): DraftGroupCard[] {
  const safeSize = Math.max(1, Math.min(50, size || 5));
  const validStatements = statements.filter((s) => s.title.trim().length > 0);

  // Deduplicate students by id and partition by (college, grad_year) cohort
  const uniqueMap = new Map<string, GroupStudent>();
  for (const s of students) {
    if (s?.id && !uniqueMap.has(s.id)) uniqueMap.set(s.id, s);
  }
  const buckets = new Map<string, GroupStudent[]>();
  for (const s of uniqueMap.values()) {
    const key = getStudentCohortKey(s);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(s);
  }

  const next: DraftGroupCard[] = [];
  let idx = 0;
  for (const cohortStudents of buckets.values()) {
    for (let i = 0; i < cohortStudents.length; i += safeSize) {
      const slice = cohortStudents.slice(i, i + safeSize);
      const sample = slice[0];
      next.push({
        id: `grp-${Date.now()}-${idx}`,
        name: `Group ${idx + 1}`,
        leaderId: slice[0]?.id || null,
        statementId: autoAssignStatements && validStatements.length > 0 ? validStatements[idx % validStatements.length].id : null,
        college_id: sample?.college_id || null,
        college_name: sample?.college_name || null,
        grad_year: sample?.grad_year || null,
        students: slice,
      });
      idx += 1;
    }
  }
  return next;
}

export default function GroupFormationBoardModal({
  isOpen,
  onClose,
  groups,
  allStudents,
  groupSize,
  showStatementSelector,
  statements,
  onChangeGroups,
  onResplit,
}: GroupFormationBoardModalProps) {
  const [search, setSearch] = useState('');
  const [splitSizeInput, setSplitSizeInput] = useState(String(groupSize));
  const [dragPayload, setDragPayload] = useState<{ studentId: string; fromGroupId: string | null } | null>(null);
  const [hoverTarget, setHoverTarget] = useState<string | null>(null);
  const [dragMode, setDragMode] = useState<'add' | 'swap'>('add');

  useEffect(() => {
    setSplitSizeInput(String(groupSize));
  }, [groupSize]);

  const unassignedStudents = useMemo(() => {
    const assignedIds = new Set(groups.flatMap((g) => g.students.map((s) => s.id)));
    return allStudents.filter((s) => !assignedIds.has(s.id));
  }, [allStudents, groups]);

  const studentById = useMemo(() => {
    const map = new Map<string, GroupStudent>();
    for (const s of allStudents) map.set(s.id, s);
    return map;
  }, [allStudents]);

  const validStatements = useMemo(
    () => statements.filter((s) => s.title.trim().length > 0),
    [statements],
  );

  if (!isOpen) return null;

  const q = search.trim().toLowerCase();
  const matchesSearch = (s: GroupStudent) =>
    !q || (s.name || '').toLowerCase().includes(q) || (s.email || '').toLowerCase().includes(q);

  const moveStudentToGroup = (studentId: string, fromGroupId: string | null, toGroupId: string | null) => {
    if (fromGroupId === toGroupId) return;
    const student = studentById.get(studentId);
    if (!student) return;

    if (toGroupId !== null) {
      const targetGroup = groups.find((g) => g.id === toGroupId);
      const targetCohort = targetGroup ? getGroupCohortKey(targetGroup) : null;
      if (targetCohort && getStudentCohortKey(student) !== targetCohort) {
        toast.error('Students can only be grouped within the same college and batch');
        return;
      }
    }

    const next = groups.map((g) => {
      let members = g.students;
      if (g.id === fromGroupId) {
        members = members.filter((s) => s.id !== studentId);
      }
      if (g.id === toGroupId && !members.some((s) => s.id === studentId)) {
        members = [...members, student];
      }
      const nextLeader = members.some((s) => s.id === g.leaderId) ? g.leaderId : (members[0]?.id || null);
      const nextCohort = members[0]
        ? { college_id: members[0].college_id || null, college_name: members[0].college_name || null, grad_year: members[0].grad_year || null }
        : { college_id: g.college_id || null, college_name: g.college_name || null, grad_year: g.grad_year || null };
      return { ...g, ...nextCohort, students: members, leaderId: nextLeader };
    });
    onChangeGroups(next);
  };

  const swapStudents = (
    studentAId: string,
    groupAId: string | null,
    studentBId: string,
    groupBId: string | null,
  ) => {
    if (studentAId === studentBId) return;
    const studentA = studentById.get(studentAId);
    const studentB = studentById.get(studentBId);
    if (!studentA || !studentB) return;

    if (groupAId === groupBId && groupAId !== null) return;

    if (getStudentCohortKey(studentA) !== getStudentCohortKey(studentB)) {
      toast.error('Students can only be swapped within the same college and batch');
      return;
    }

    const next = groups.map((g) => {
      let members = [...g.students];
      if (g.id === groupAId) {
        members = members.map((s) => (s.id === studentAId ? studentB : s));
      } else if (g.id === groupBId) {
        members = members.map((s) => (s.id === studentBId ? studentA : s));
      }
      const nextLeader = members.some((s) => s.id === g.leaderId) ? g.leaderId : (members[0]?.id || null);
      return { ...g, students: members, leaderId: nextLeader };
    });
    onChangeGroups(next);
  };

  const addEmptyGroup = () => {
    const idx = groups.length;
    onChangeGroups([
      ...groups,
      {
        id: `grp-${Date.now()}-${idx}`,
        name: `Group ${idx + 1}`,
        leaderId: null,
        statementId: showStatementSelector && validStatements.length > 0 ? validStatements[idx % validStatements.length].id : null,
        students: [],
      },
    ]);
  };

  const deleteGroup = (groupId: string) => {
    onChangeGroups(groups.filter((g) => g.id !== groupId));
  };

  return (
    <div className='fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-3 sm:p-5'>
      <div className='w-full max-w-7xl h-[90vh] rounded-2xl bg-white shadow-2xl border border-slate-200 flex flex-col overflow-hidden'>
        {/* Header */}
        <div className='px-5 py-4 border-b border-slate-200 space-y-3 bg-slate-50/70'>
          <div className='flex items-start justify-between gap-3'>
            <div>
              <div className='flex items-center gap-2'>
                <Users className='w-5 h-5 text-[#333D7C]' />
                <h2 className='text-lg font-bold text-[#1e293b]'>Group Formation Board</h2>
                <span className='px-2 py-0.5 rounded-full text-xs font-semibold bg-indigo-50 text-[#333D7C]'>
                  {allStudents.length} Students • {groups.length} Groups
                </span>
              </div>
              <p className='text-xs text-slate-500 mt-0.5'>
                {dragMode === 'add'
                  ? 'Add / Move mode: drag a student onto any same-college, same-batch group (even if full) to add them. Click the crown to set the Group Leader.'
                  : 'Swap mode: drag a student onto another student in the same college and batch to swap them. Click the crown to set the Group Leader.'}
              </p>
            </div>
            <button type='button' onClick={onClose} className='p-1.5 text-slate-400 hover:text-slate-700 rounded-lg hover:bg-slate-200/60 cursor-pointer shrink-0'>
              <X className='w-4 h-4' />
            </button>
          </div>

          <div className='flex flex-wrap items-center gap-2'>
            <div className='relative'>
              <Search className='w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2' />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder='Search student...'
                className='pl-8 pr-3 py-1.5 text-xs rounded-lg border border-slate-200 bg-white w-48'
              />
            </div>
            <div className='inline-flex items-center rounded-lg border border-slate-200 bg-white overflow-hidden'>
              <input
                type='number'
                min={1}
                max={50}
                value={splitSizeInput}
                onChange={(e) => setSplitSizeInput(e.target.value)}
                className='w-12 px-2 py-1.5 text-xs font-semibold text-center text-slate-800 border-r border-slate-200 focus:outline-none'
                title='Students per group'
              />
              <button
                type='button'
                onClick={() => {
                  const parsed = Math.max(1, Math.min(50, Number(splitSizeInput) || groupSize || 2));
                  setSplitSizeInput(String(parsed));
                  onResplit(parsed);
                }}
                className='inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer'
              >
                <Shuffle className='w-3.5 h-3.5' /> Re-split ({Math.max(1, Number(splitSizeInput) || groupSize)}/group)
              </button>
            </div>
            <div className='inline-flex items-center rounded-lg border border-slate-200 bg-white p-0.5'>
              <button
                type='button'
                onClick={() => setDragMode('add')}
                className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer transition-colors ${
                  dragMode === 'add' ? 'bg-[#333D7C] text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Add / Move
              </button>
              <button
                type='button'
                onClick={() => setDragMode('swap')}
                className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer transition-colors ${
                  dragMode === 'swap' ? 'bg-[#333D7C] text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Swap
              </button>
            </div>
            <button
              type='button'
              onClick={addEmptyGroup}
              className='inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold border border-indigo-200 bg-indigo-50 text-[#333D7C] hover:bg-indigo-100 cursor-pointer'
            >
              <Plus className='w-3.5 h-3.5' /> Add Group
            </button>
          </div>
        </div>

        {/* Cards Grid */}
        <div className='flex-1 overflow-y-auto p-5 bg-slate-50/50 space-y-5'>
          {unassignedStudents.length > 0 && (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setHoverTarget('unassigned');
              }}
              onDragLeave={() => setHoverTarget(null)}
              onDrop={(e) => {
                e.preventDefault();
                setHoverTarget(null);
                if (dragPayload) {
                  moveStudentToGroup(dragPayload.studentId, dragPayload.fromGroupId, null);
                  setDragPayload(null);
                }
              }}
              className={`rounded-xl border-2 border-dashed p-4 bg-white transition-colors ${
                hoverTarget === 'unassigned' ? 'border-amber-500 bg-amber-50/40' : 'border-amber-300'
              }`}
            >
              <div className='flex items-center justify-between mb-2.5'>
                <span className='text-xs font-bold text-amber-800'>
                  Unassigned Students ({unassignedStudents.length})
                </span>
                <span className='text-[11px] text-amber-600'>Drag any student below into a group card</span>
              </div>
              <div className='flex flex-wrap gap-2'>
                {unassignedStudents.filter(matchesSearch).map((s) => (
                  <div
                    key={s.id}
                    draggable
                    onDragStart={() => setDragPayload({ studentId: s.id, fromGroupId: null })}
                    onDragEnd={() => setDragPayload(null)}
                    className='flex items-center gap-2 px-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-xs cursor-grab active:cursor-grabbing hover:border-indigo-300'
                  >
                    <GripVertical className='w-3.5 h-3.5 text-slate-400' />
                    <span className='font-medium text-slate-800'>{s.name || s.email}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className='grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4'>
            {groups.map((grp) => {
              const draggedStudent = dragPayload ? studentById.get(dragPayload.studentId) : null;
              const grpCohort = getGroupCohortKey(grp);
              const isCompatibleDrop = !draggedStudent || !grpCohort || getStudentCohortKey(draggedStudent) === grpCohort;
              const cohortCollege = grp.college_name || grp.students[0]?.college_name;
              const cohortYear = grp.grad_year || grp.students[0]?.grad_year;

              return (
              <div
                key={grp.id}
                onDragOver={(e) => {
                  if (!isCompatibleDrop) return;
                  e.preventDefault();
                  setHoverTarget(grp.id);
                }}
                onDragLeave={() => setHoverTarget(null)}
                onDrop={(e) => {
                  e.preventDefault();
                  setHoverTarget(null);
                  if (dragPayload) {
                    moveStudentToGroup(dragPayload.studentId, dragPayload.fromGroupId, grp.id);
                    setDragPayload(null);
                  }
                }}
                className={`rounded-xl border bg-white p-4 flex flex-col gap-3 shadow-2xs transition-all ${
                  !isCompatibleDrop
                    ? 'border-slate-200 opacity-45 cursor-not-allowed'
                    : hoverTarget === grp.id
                      ? 'border-[#333D7C] ring-2 ring-indigo-100'
                      : 'border-slate-200'
                }`}
              >
                {/* Group Card Header */}
                <div className='flex items-center justify-between gap-2'>
                  <input
                    value={grp.name}
                    onChange={(e) =>
                      onChangeGroups(groups.map((g) => (g.id === grp.id ? { ...g, name: e.target.value } : g)))
                    }
                    className='font-bold text-sm text-[#1e293b] px-2 py-1 rounded-md border border-transparent hover:border-slate-200 focus:border-indigo-300 focus:outline-none flex-1 min-w-0'
                  />
                  <span
                    className={`px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0 ${
                      grp.students.length > groupSize
                        ? 'bg-amber-100 text-amber-800'
                        : 'bg-slate-100 text-slate-700'
                    }`}
                  >
                    {grp.students.length} / {groupSize}
                  </span>
                  {groups.length > 1 && (
                    <button
                      type='button'
                      onClick={() => deleteGroup(grp.id)}
                      title='Delete group (moves members to Unassigned)'
                      className='p-1 text-slate-400 hover:text-red-600 rounded-md cursor-pointer'
                    >
                      <Trash2 className='w-3.5 h-3.5' />
                    </button>
                  )}
                </div>
                {(cohortCollege || cohortYear) && (
                  <div className='px-2 py-1 rounded-md bg-slate-50 border border-slate-100 text-[11px] text-slate-600 font-medium truncate'>
                    {cohortCollege || 'College'}{cohortYear ? ` • Batch ${cohortYear}` : ''}
                  </div>
                )}

                {/* Problem Statement Selector (Project & Hackathon) */}
                {showStatementSelector && (
                  <div>
                    <label className='block text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1'>
                      Assigned Problem Statement
                    </label>
                    {validStatements.length === 0 ? (
                      <div className='px-2.5 py-1.5 text-[11px] rounded-lg border border-amber-200 bg-amber-50 text-amber-800'>
                        Create at least one Problem Statement first to assign it to this group.
                      </div>
                    ) : (
                      <select
                        value={grp.statementId && validStatements.some((s) => s.id === grp.statementId) ? grp.statementId : ''}
                        onChange={(e) =>
                          onChangeGroups(
                            groups.map((g) => (g.id === grp.id ? { ...g, statementId: e.target.value || null } : g)),
                          )
                        }
                        className='w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 bg-slate-50 text-slate-800 font-medium'
                      >
                        <option value=''>Auto-assign evenly</option>
                        {validStatements.map((st, idx) => (
                          <option key={st.id} value={st.id}>
                            #{idx + 1}: {st.title}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}

                {/* Student Cards */}
                <div className='space-y-2 flex-1 min-h-[96px]'>
                  {grp.students.length === 0 ? (
                    <div className='h-24 flex items-center justify-center rounded-lg border border-dashed border-slate-200 text-xs text-slate-400'>
                      Drop students here
                    </div>
                  ) : (
                    grp.students.filter(matchesSearch).map((s) => {
                      const isLeader = grp.leaderId === s.id;
                      return (
                        <div
                          key={s.id}
                          draggable
                          onDragStart={() => setDragPayload({ studentId: s.id, fromGroupId: grp.id })}
                          onDragEnd={() => setDragPayload(null)}
                          onDragOver={(e) => e.preventDefault()}
                          onDrop={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            if (dragPayload) {
                              if (dragMode === 'add') {
                                moveStudentToGroup(dragPayload.studentId, dragPayload.fromGroupId, grp.id);
                              } else {
                                swapStudents(dragPayload.studentId, dragPayload.fromGroupId, s.id, grp.id);
                              }
                              setDragPayload(null);
                              setHoverTarget(null);
                            }
                          }}
                          className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border text-xs cursor-grab active:cursor-grabbing transition-colors ${
                            isLeader
                              ? 'border-indigo-200 bg-indigo-50/50'
                              : 'border-slate-200 bg-slate-50/60 hover:bg-white'
                          }`}
                        >
                          <div className='flex items-center gap-2 min-w-0'>
                            <GripVertical className='w-3.5 h-3.5 text-slate-400 shrink-0' />
                            <div className='min-w-0'>
                              <p className='font-semibold text-slate-800 truncate'>{s.name || 'Student'}</p>
                              <p className='text-[11px] text-slate-500 truncate'>
                                {s.email}
                                {s.grad_year ? ` • ${s.grad_year}` : ''}
                              </p>
                            </div>
                          </div>

                          <div className='flex items-center gap-1 shrink-0'>
                            <button
                              type='button'
                              onClick={() =>
                                onChangeGroups(groups.map((g) => (g.id === grp.id ? { ...g, leaderId: s.id } : g)))
                              }
                              title={isLeader ? 'Group Leader' : 'Set as Group Leader'}
                              className={`p-1 rounded-md cursor-pointer ${
                                isLeader
                                  ? 'text-amber-600 bg-amber-100/80'
                                  : 'text-slate-400 hover:text-amber-600 hover:bg-amber-50'
                              }`}
                            >
                              <Crown className='w-3.5 h-3.5' />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
              );
            })}
          </div>
        </div>

        {/* Footer */}
        <div className='px-5 py-3 border-t border-slate-200 bg-white flex items-center justify-between gap-3'>
          <span className='text-xs text-slate-500'>
            {allStudents.length - unassignedStudents.length} of {allStudents.length} students assigned across {groups.length} group(s)
          </span>
          <button
            type='button'
            onClick={onClose}
            className='px-5 py-2 rounded-lg text-xs font-semibold bg-[#333D7C] text-white hover:bg-[#283063] cursor-pointer'
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
