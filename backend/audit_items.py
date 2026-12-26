"""Read-only audit of retail_book.items for data abnormalities. No writes."""
from pymongo import MongoClient
from collections import Counter

c = MongoClient('mongodb://localhost:27017')
db = c['retail_book']
items = db.items

print('total items:', items.count_documents({}))
print('cancelled:', items.count_documents({'cancelled': True}))
print()

def dist(field, limit=40):
    print(f'== {field} ==')
    for d in items.aggregate([
        {'$group': {'_id': f'${field}', 'n': {'$sum': 1}}},
        {'$sort': {'n': -1}}, {'$limit': limit},
    ]):
        print('  ', repr(d['_id']), d['n'])
    print()

for f in ['tailoring_status', 'embroidery_status', 'fabric_pay_mode',
          'tailoring_pay_mode', 'embroidery_pay_mode', 'addon_pay_mode']:
    dist(f)

CANON_TAILOR = {'N/A', 'Not Required', 'Awaiting Order', 'Pending', 'Stitched', 'Delivered'}
CANON_EMB = {'N/A', 'Not Required', 'Required', 'In Progress', 'Finished'}

def show(title, query, proj=None, limit=50):
    docs = list(items.find(query, proj or {'_id': 0}).limit(limit))
    n = items.count_documents(query)
    print(f'== {title}: {n} ==')
    for d in docs[:limit]:
        print('  ', d)
    print()

# 1. Non-canonical status values
show('non-canonical tailoring_status',
     {'tailoring_status': {'$exists': True, '$nin': list(CANON_TAILOR)}})
show('non-canonical embroidery_status',
     {'embroidery_status': {'$exists': True, '$nin': list(CANON_EMB)}})

# 2. Status/order_no inconsistencies
show('Awaiting Order but has real order_no',
     {'tailoring_status': 'Awaiting Order',
      'order_no': {'$exists': True, '$nin': ['N/A', '', None]}})
show('Pending/Stitched/Delivered but order_no N/A/missing',
     {'tailoring_status': {'$in': ['Pending', 'Stitched', 'Delivered']},
      '$or': [{'order_no': {'$in': ['N/A', '', None]}}, {'order_no': {'$exists': False}}]})
show('N/A or Not Required status but has order_no',
     {'tailoring_status': {'$in': ['N/A', 'Not Required']},
      'order_no': {'$exists': True, '$nin': ['N/A', '', None]}},
     limit=20)

# 3. Amount math: pending should ~= amount - received (where pay_mode not Settled)
mismatch = []
for d in items.find({'tailoring_amount': {'$gt': 0}},
                    {'_id': 0, 'id': 1, 'ref': 1, 'name': 1, 'tailoring_amount': 1,
                     'tailoring_received': 1, 'tailoring_pending': 1,
                     'tailoring_pay_mode': 1}):
    amt = float(d.get('tailoring_amount') or 0)
    rec = float(d.get('tailoring_received') or 0)
    pen = d.get('tailoring_pending')
    if pen is None:
        continue
    pen = float(pen)
    if abs(pen - (amt - rec)) > 0.02:
        mismatch.append({**d, 'expected_pending': round(amt - rec, 2)})
print(f'== tailoring_pending != amount - received: {len(mismatch)} ==')
for d in mismatch[:30]:
    print('  ', d)
print()

# same for fabric / embroidery / addon
for cat in ['fabric', 'embroidery', 'addon']:
    mism = []
    for d in items.find({f'{cat}_amount': {'$gt': 0}},
                        {'_id': 0, 'id': 1, 'ref': 1, f'{cat}_amount': 1,
                         f'{cat}_received': 1, f'{cat}_pending': 1,
                         f'{cat}_pay_mode': 1}):
        amt = float(d.get(f'{cat}_amount') or 0)
        rec = float(d.get(f'{cat}_received') or 0)
        pen = d.get(f'{cat}_pending')
        if pen is None:
            continue
        if abs(float(pen) - (amt - rec)) > 0.02:
            mism.append(d)
    print(f'== {cat}_pending mismatches: {len(mism)} ==')
    for d in mism[:15]:
        print('  ', d)
    print()

# 4. Negative values
show('negative amounts',
     {'$or': [{f'{c}_amount': {'$lt': 0}} for c in ['fabric', 'tailoring', 'embroidery', 'addon']]})
show('negative pending',
     {'$or': [{f'{c}_pending': {'$lt': 0}} for c in ['fabric', 'tailoring', 'embroidery', 'addon']]})

# 5. Missing core fields
show('missing ref', {'$or': [{'ref': {'$exists': False}}, {'ref': {'$in': [None, '']}}]})
show('missing id', {'id': {'$exists': False}})
show('missing name', {'$or': [{'name': {'$exists': False}}, {'name': {'$in': [None, '']}}]})

# 6. tailoring_amount>0 but status N/A / status active but amount 0
show('status active but tailoring_amount 0/missing',
     {'tailoring_status': {'$in': ['Awaiting Order', 'Pending', 'Stitched']},
      '$or': [{'tailoring_amount': {'$in': [0, None]}}, {'tailoring_amount': {'$exists': False}}]})
show('tailoring_amount>0 but status N/A',
     {'tailoring_amount': {'$gt': 0}, 'tailoring_status': {'$in': ['N/A', 'Not Required']}})

# 7. pay_mode sanity: non-settled mode but pending==0 and received==amount? (over/under)
show('received > amount (overpaid)',
     {'$or': [{f'{c}_received': {'$gt': 0}} for c in ['fabric', 'tailoring', 'embroidery', 'addon']]},
     limit=5)  # placeholder - real check below

for cat in ['fabric', 'tailoring', 'embroidery', 'addon']:
    over = []
    for d in items.find({f'{cat}_received': {'$gt': 0}, f'{cat}_amount': {'$gt': 0}},
                        {'_id': 0, 'id': 1, 'ref': 1, f'{cat}_amount': 1,
                         f'{cat}_received': 1, f'{cat}_pending': 1, f'{cat}_pay_mode': 1}):
        if float(d.get(f'{cat}_received') or 0) - float(d.get(f'{cat}_amount') or 0) > 0.02:
            over.append(d)
    print(f'== {cat}_received > amount: {len(over)} ==')
    for d in over[:15]:
        print('  ', d)
    print()

# 8. delivery_date sanity for active tailoring
show('active tailoring with missing/odd delivery_date',
     {'tailoring_status': {'$in': ['Pending', 'Stitched', 'Delivered']},
      '$or': [{'delivery_date': {'$in': ['N/A', '', None]}}, {'delivery_date': {'$exists': False}}]})

# 9. overdue orders (Pending/Stitched past delivery date)
today = '2026-02-13'  # will compute properly below
from datetime import date
today = date.today().isoformat()
overdue = list(items.find({
    'delivery_date': {'$lt': today, '$gt': '', '$ne': 'N/A'},
    'tailoring_status': {'$in': ['Pending', 'Stitched']},
    'cancelled': {'$ne': True},
}, {'_id': 0, 'ref': 1, 'name': 1, 'order_no': 1, 'delivery_date': 1, 'tailoring_status': 1}).limit(50))
print(f'== overdue tailoring orders (delivery_date < {today}): {items.count_documents({"delivery_date": {"$lt": today, "$gt": "", "$ne": "N/A"}, "tailoring_status": {"$in": ["Pending","Stitched"]}, "cancelled": {"$ne": True}})} ==')
for d in overdue:
    print('  ', d)
print()

# 10. embroidery Required but no amount
show('embroidery Required but amount 0/missing',
     {'embroidery_status': {'$in': ['Required', 'In Progress', 'Finished']},
      '$or': [{'embroidery_amount': {'$in': [0, None]}}, {'embroidery_amount': {'$exists': False}}]})

# 11. labour fields sanity
show('labour_paid Yes but labour_amount 0',
     {'labour_paid': 'Yes', '$or': [{'labour_amount': {'$in': [0, None]}}, {'labour_amount': {'$exists': False}}]})

print('AUDIT COMPLETE')
