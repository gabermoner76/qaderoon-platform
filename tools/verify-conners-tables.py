#!/usr/bin/env python3
"""فحص جداول كونرز المعيارية بعد نقلها إلى src-data/conners.json.

الاستخدام: python3 tools/verify-conners-tables.py [tableKey ...]

بيتحقق من:
  1) كل مفتاح جدول من العشرة موجود ومترجم (tables[key].cols لكل مقياس A-N).
  2) الدرجات الخام أعداد صحيحة متصلة من 0 لأقصى قيمة في العمود.
  3) T-score عدد صحيح منطقي (30-100).
  4) العلاقة طردية: كل ما الدرجة الخام تزيد، الـT يزيد أو يثبت (مفيش نزول).
  5) آخر خلية في العمود بتوصل 90 (لو العمود ممتد) — تقرير بس، مش خطأ.
"""
import json, sys, os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, 'src-data', 'conners.json')
SUBS = list('ABCDEFGHIJKLMN')
KEYS = ['male-3-5', 'male-6-8', 'male-9-11', 'male-12-14', 'male-15-17',
        'female-3-5', 'female-6-8', 'female-9-11', 'female-12-14', 'female-15-17']

def main():
    d = json.load(open(DATA, encoding='utf-8'))
    tables = d.get('tables') or {}
    want = sys.argv[1:] or KEYS
    problems = 0
    for key in want:
        t = tables.get(key)
        if not t:
            print(f'[{key}] مش منقول')
            problems += 1
            continue
        cols = t.get('cols') or {}
        print(f'[{key}] مقاييس: {len(cols)}/{len(SUBS)}')
        for sub in SUBS:
            col = cols.get(sub)
            if not col:
                print(f'   {sub}: ناقص')
                problems += 1
                continue
            raws = sorted(int(k) for k in col.keys())
            gaps = [r for r in range(raws[0], raws[-1] + 1) if r not in raws]
            vals = [col[str(r)] for r in raws]
            bad_range = [(r, v) for r, v in zip(raws, vals) if not (30 <= v <= 100)]
            drops = [(raws[i], vals[i], vals[i + 1]) for i in range(len(vals) - 1) if vals[i + 1] < vals[i]]
            if gaps:
                print(f'   {sub}: فجوات في الدرجات الخام {gaps[:8]}')
                problems += 1
            if bad_range:
                print(f'   {sub}: قيم خارج 30-100 {bad_range[:5]}')
                problems += 1
            if drops:
                print(f'   {sub}: نزول في الـT {drops[:5]}')
                problems += 1
            if vals and vals[-1] < 90:
                print(f'   {sub}: أقصى T = {vals[-1]} عند خام {raws[-1]} (راجع آخر الصف)')
    print('مشاكل:', problems)
    return 1 if problems else 0

if __name__ == '__main__':
    sys.exit(main())
