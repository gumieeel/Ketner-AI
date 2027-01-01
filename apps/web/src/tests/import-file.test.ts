import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  ImportFileError,
  guessColumns,
  parseCsv,
  partsOf,
  readTable,
  toRows,
} from '@/features/customers/import-file';

const bytes = (text: string) => new TextEncoder().encode(text);
const problem = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof ImportFileError ? error.problem : 'other';
  }
  return null;
};

/** Настоящая книга: общий словарь строк, телефон числом, пропуск ячейки, второй лист первым файлом. */
const workbook = () =>
  zipSync({
    'xl/workbook.xml': strToU8(
      '<workbook xmlns="m" xmlns:r="r"><sheets><sheet name="База" r:id="rId7"/><sheet name="Старое" r:id="rId1"/></sheets></workbook>',
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      '<Relationships xmlns="p"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId7" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    ),
    'xl/sharedStrings.xml': strToU8(
      '<sst xmlns="m"><si><t>Фамилия</t></si><si><t>Имя</t></si><si><t>Мобильный</t></si><si><r><t>Ко</t></r><r><t>ва</t></r></si><si><t>Асель</t></si><si><t>Город</t></si></sst>',
    ),
    'xl/worksheets/sheet1.xml': strToU8('<worksheet xmlns="m"><sheetData/></worksheet>'),
    'xl/worksheets/sheet2.xml': strToU8(
      '<worksheet xmlns="m"><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>5</v></c></row><row><c r="A2" t="s"><v>3</v></c><c r="B2" t="s"><v>4</v></c><c r="C2"><v>8.7001234567E10</v></c><c r="D2" t="inlineStr"><is><t>Алматы</t></is></c></row><row><c r="C3"><v>77010000000</v></c></row></sheetData></worksheet>',
    ),
  });

describe('файл с клиентами', () => {
  it('CSV: «;», кавычки, перенос внутри ячейки, windows-1251', () => {
    expect(parseCsv('\ufeffИмя;Заметка\r\n"Ким; Марат";"Любит ""утро""\nи тишину"\r\n')).toEqual([
      ['Имя', 'Заметка'],
      ['Ким; Марат', 'Любит "утро"\nи тишину'],
    ]);
    // «Имя;Тел» и «Ян;87001234567» в windows-1251.
    const old = new Uint8Array([
      0xc8,
      0xec,
      0xff,
      0x3b,
      0xd2,
      0xe5,
      0xeb,
      0x0a,
      0xdf,
      0xed,
      0x3b,
      ...bytes('87001234567'),
    ]);
    expect(readTable('база.csv', old)).toEqual([
      ['Имя', 'Тел'],
      ['Ян', '87001234567'],
    ]);
  });

  it('Excel: первый лист книги, телефон числом, колонки названы — роли угаданы', () => {
    const table = readTable('база.xlsx', workbook());
    expect(table).toEqual([
      ['Фамилия', 'Имя', 'Мобильный', 'Город'],
      ['Кова', 'Асель', '87001234567', 'Алматы'],
      ['', '', '77010000000', ''],
    ]);
    const { header, roles } = guessColumns(table);
    expect(header).toBe(true);
    expect(roles).toEqual(['name', 'name', 'phone', 'skip']);
    expect(toRows(table, header, ['name', 'name', 'phone', 'note'])[0]).toEqual({
      name: 'Кова Асель',
      phone: '87001234567',
      email: null,
      note: 'Город: Алматы',
      tags: [],
    });
  });

  it('без заголовка колонки видны по содержимому; номер строки — не телефон', () => {
    const plain = [
      ['1', 'Марат', '+7 700 123-45-67', 'm@example.test'],
      ['2', 'Асель', '8 701 000 00 00', ''],
    ];
    expect(guessColumns(plain)).toEqual({
      header: false,
      roles: ['skip', 'name', 'phone', 'email'],
    });
    expect(
      guessColumns([
        ['Номер', 'Клиент'],
        ['1', 'Марат'],
      ]).roles,
    ).toEqual(['skip', 'name']);
  });

  it('контакты телефона: имя в quoted-printable, первый номер, пустые карточки пропущены', () => {
    const cards = [
      'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Марат Ким\r\nitem1.TEL;type=CELL:+7 700 123-45-67\r\nTEL:+7 701\r\nEND:VCARD',
      'BEGIN:VCARD\r\nFN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=D0=AF=\r\n=D0=BD\r\nEND:VCARD',
      'BEGIN:VCARD\r\nVERSION:2.1\r\nEND:VCARD',
    ].join('\r\n');
    expect(readTable('contacts.vcf', bytes(cards))).toEqual([
      ['Имя', 'Телефон', 'Почта', 'Заметка'],
      ['Марат Ким', '+7 700 123-45-67', '', ''],
      ['Ян', '', '', ''],
    ]);
  });

  it('второй телефон уходит в заметку, метки делятся по запятой', () => {
    const [row] = toRows([['Ерлан', '87000000001', '87000000002', 'VIP, опт']], false, [
      'name',
      'phone',
      'phone',
      'tags',
    ]);
    expect(row).toEqual({
      name: 'Ерлан',
      phone: '87000000001',
      email: null,
      note: '87000000002',
      tags: ['VIP', 'опт'],
    });
  });

  it('старый Excel, пустой и нечитаемый файл — понятная причина, а не мусор', () => {
    expect(problem(() => readTable('a.xls', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])))).toBe(
      'old_excel',
    );
    expect(problem(() => readTable('a.csv', bytes(' \n;;\n')))).toBe('empty');
    expect(problem(() => readTable('a.xlsx', new Uint8Array([0x50, 0x4b, 1, 2])))).toBe(
      'unreadable',
    );
    expect(problem(() => readTable('a.bin', new Uint8Array([1, 0, 2, 0])))).toBe('unreadable');
  });

  it('части: не больше 500 строк и не длиннее запроса', () => {
    const rows = Array.from({ length: 1_100 }, (_, at) => ({ name: `К${at}` }));
    expect(partsOf(rows).map((part) => part.length)).toEqual([500, 500, 100]);
    const long = Array.from({ length: 300 }, () => ({ name: 'К', note: 'ы'.repeat(2_000) }));
    expect(partsOf(long).every((part) => JSON.stringify(part).length < 330_000)).toBe(true);
  });
});
