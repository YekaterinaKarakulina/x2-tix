// Copyright (C) 2026 AlgoX2 Corp
//
// License: Apache
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// From x2 ts/samp_tix/src/hall.ts (SDK 0.2.1).
//

// The layout of the hall: where each seat number sits and what a fan calls it.
//
// The box office numbers its seats from the stage outward and sells the lowest free
// number as the best free seat, so the numbering is the order the hall fills
// in.  Seats 1 to 200 are the floor, ten rows of twenty, row 1 at the stage.
// Seats 201 to 1000 are the eight stands, five rows of twenty each: first row 1
// of every stand, nearest stands first, then row 2 of every stand, and so on.
// So the hall fills in a wave that starts at the stage.  The box office knows
// only the numbers; this file alone places them.

export const NSEAT = 1000
const NFLOOR = 200
const ROW_LEN = 20
const STAND_ROWS = 5
// the stands, nearest the stage first: A and H beside the stage, B and G
// further back on the sides, C to F across the back
const STAND_ORDER = ['A', 'H', 'B', 'G', 'C', 'D', 'E', 'F']

// The drawing is a 1100 by 740 box, the stage at its top.
export const VIEW_W = 1100
export const VIEW_H = 740
export const STAGE = { x: 350, y: 18, w: 400, h: 58 }
const FLOOR_CELL = 18
const FLOOR_X = 370
const FLOOR_Y = 104
const STAND_CELL = 12

// One block of seats: the floor or a stand, with the box it is drawn in.
export interface Section {
  name: string // 'Floor', or the stand letter
  label: string // what a fan reads: 'Floor', 'Stand C'
  x: number
  y: number
  w: number
  h: number
}

// One seat: its NUMBER, its SECTION, its ROW and its place in the row (POS),
// both from 1, and the centre of its dot (X, Y) and the dot's radius R.
export interface Seat {
  number: number
  section: Section
  row: number
  pos: number
  x: number
  y: number
  r: number
}

// The box each stand is drawn in.  A left stand runs down the left side, row 1
// on its right, nearest the floor; a right stand mirrors it; a back stand runs
// across the bottom, row 1 on top.
const STAND_BOX: Record<string, { x: number; y: number; side: 'left' | 'right' | 'back' }> = {
  A: { x: 230, y: 96, side: 'left' },
  B: { x: 230, y: 356, side: 'left' },
  H: { x: 810, y: 96, side: 'right' },
  G: { x: 810, y: 356, side: 'right' },
  C: { x: 64, y: 626, side: 'back' },
  D: { x: 320, y: 626, side: 'back' },
  E: { x: 576, y: 626, side: 'back' },
  F: { x: 832, y: 626, side: 'back' },
}

// The sections, the floor first, then the stands from A to H.
function MakeSections(): Map<string, Section> {
  const ret = new Map<string, Section>()
  ret.set('Floor', { name: 'Floor', label: 'Floor', x: FLOOR_X - 6, y: FLOOR_Y - 6, w: ROW_LEN * FLOOR_CELL, h: (NFLOOR / ROW_LEN) * FLOOR_CELL })
  for (const name of [...STAND_ORDER].sort()) {
    const box = STAND_BOX[name]
    const across = box.side === 'back'
    ret.set(name, {
      name,
      label: `Stand ${name}`,
      x: box.x - 4,
      y: box.y - 4,
      w: (across ? ROW_LEN : STAND_ROWS) * STAND_CELL,
      h: (across ? STAND_ROWS : ROW_LEN) * STAND_CELL,
    })
  }
  return ret
}

export const SECTIONS = MakeSections()

// The seat with NUMBER, from 1 to NSEAT.
function MakeSeat(number: number): Seat {
  let ret: Seat
  if (number <= NFLOOR) {
    const idx = number - 1
    const row = Math.floor(idx / ROW_LEN) + 1
    const pos = (idx % ROW_LEN) + 1
    ret = {
      number,
      section: SECTIONS.get('Floor'),
      row,
      pos,
      x: FLOOR_X + (pos - 1) * FLOOR_CELL + 3,
      y: FLOOR_Y + (row - 1) * FLOOR_CELL + 3,
      r: 6.5,
    }
  } else {
    const idx = number - NFLOOR - 1
    const row = Math.floor(idx / (STAND_ORDER.length * ROW_LEN)) + 1
    const name = STAND_ORDER[Math.floor((idx % (STAND_ORDER.length * ROW_LEN)) / ROW_LEN)]
    const pos = (idx % ROW_LEN) + 1
    const box = STAND_BOX[name]
    const depth = (row - 1) * STAND_CELL
    const along = (pos - 1) * STAND_CELL
    let x = box.x + along
    let y = box.y + depth
    if (box.side === 'left') {
      x = box.x + (STAND_ROWS - 1) * STAND_CELL - depth
      y = box.y + along
    } else if (box.side === 'right') {
      x = box.x + depth
      y = box.y + along
    }
    ret = { number, section: SECTIONS.get(name), row, pos, x: x + 2, y: y + 2, r: 4.5 }
  }
  return ret
}

export const SEATS: Seat[] = Array.from({ length: NSEAT }, (_, i) => MakeSeat(i + 1))

// The seat with NUMBER, or undefined when the hall has none.
export function SeatOf(number: number): Seat | undefined {
  return number >= 1 && number <= NSEAT ? SEATS[number - 1] : undefined
}

// What a fan reads for seat NUMBER: 'Floor, row 2, seat 7' or 'Stand C, row 3, seat 12'.
export function SeatLabel(number: number): string {
  const seat = SeatOf(number)
  return seat ? `${seat.section.label}, row ${seat.row}, seat ${seat.pos}` : `seat ${number}`
}

// The drawing of a hall: its seats, numbered from 1 nearest the stage, its sections by name,
// the stage, and the size of the drawing.  The Arena below is the hall of an event that carries
// no layout; layout.ts builds one for every other.
export interface Geometry {
  seats: Seat[]
  sections: Map<string, Section>
  stage: { x: number; y: number; w: number; h: number }
  viewW: number
  viewH: number
}

export const ARENA: Geometry = { seats: SEATS, sections: SECTIONS, stage: STAGE, viewW: VIEW_W, viewH: VIEW_H }

// The seat NUMBER of hall G, or undefined when it has none.
export function SeatIn(g: Geometry, number: number): Seat | undefined {
  return Number.isInteger(number) && number >= 1 && number <= g.seats.length ? g.seats[number - 1] : undefined
}

// What a buyer reads for seat NUMBER of hall G: 'Floor, row 2, seat 7'.
export function LabelIn(g: Geometry, number: number): string {
  const seat = SeatIn(g, number)
  return seat ? `${seat.section.label}, row ${seat.row}, seat ${seat.pos}` : `seat ${number}`
}
