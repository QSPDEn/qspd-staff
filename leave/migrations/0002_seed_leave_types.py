"""Leave types the user confirmed on 4 Dec 2026 (citing the Ministry of Labour).

Company-policy leave (wedding, funeral, ordination, unpaid, special personal leave) is not seeded:
those are company decisions that HR adds when the company confirms them.
"""

from decimal import Decimal as D

from django.db import migrations

SOURCE = "ตามที่ผู้ใช้ให้ไว้ 4 ธ.ค. 2026 (อ้างอิงกระทรวงแรงงาน)"

TYPES = [
    dict(code="sick", name="ลาป่วย", entitlement_text="ลาได้เท่าที่ป่วยจริง",
         yearly_paid_days=D(30), paid_ratio=D(1), evidence_after_days=3, sort_order=10,
         open_questions="ปีของวันลานับแบบไหน (ปีปฏิทินหรือปีที่เริ่มงาน)"),
    dict(code="business", name="ลากิจธุระอันจำเป็น", entitlement_text="ไม่น้อยกว่า 3 วันทำงานต่อปี",
         yearly_paid_days=D(3), paid_ratio=D(1), sort_order=20,
         open_questions="ปีของวันลานับแบบไหน"),
    dict(code="annual", name="ลาพักร้อน", entitlement_text="6 วันทำงานต่อปีเมื่อทำงานครบ 1 ปี (ใช้เอง 4 วัน บริษัทกำหนด 2 วัน)",
         yearly_paid_days=D(6), paid_ratio=D(1), sort_order=30,
         open_questions="สูตรเฉลี่ยตามสัดส่วนก่อนครบ 1 ปี, เวลาและฐานการจ่ายเงินแทนวันที่ไม่ได้ใช้"),
    dict(code="sterilization", name="ลาเพื่อทำหมัน", entitlement_text="ตามที่แพทย์กำหนด",
         paid_ratio=D(1), sort_order=40),
    dict(code="military", name="ลาเพื่อรับราชการทหาร", entitlement_text="ตามระยะเวลาที่ถูกเรียก",
         yearly_paid_days=D(60), paid_ratio=D(1), sort_order=50),
    dict(code="training", name="ลาเพื่อฝึกอบรม", entitlement_text="ตามหลักเกณฑ์ของกฎหมาย ไม่ใช่สิทธิ์อัตโนมัติ",
         paid_ratio=D(0), needs_hr_decision=True, sort_order=60,
         open_questions="บริษัทจะจ่ายค่าจ้างให้หรือไม่ในบางกรณี"),
    dict(code="maternity", name="ลาคลอด", entitlement_text="ไม่เกิน 120 วันต่อการตั้งครรภ์ (มีผล 7 ธ.ค. 2568)",
         event_max_days=D(120), event_paid_days=D(60), paid_ratio=D(1), sort_order=70),
    dict(code="childcare", name="ลาดูแลบุตรต่อเนื่องหลังคลอด", entitlement_text="ไม่เกิน 15 วัน ต้องมีใบรับรองแพทย์",
         event_max_days=D(15), event_paid_days=D(15), paid_ratio=D("0.5"), sort_order=80),
    dict(code="spouse_birth", name="ลาไปดูแลภริยาคลอด", entitlement_text="ไม่เกิน 15 วันต่อการตั้งครรภ์ ภายใน 90 วันหลังคลอด",
         event_max_days=D(15), event_paid_days=D(15), paid_ratio=D(1), sort_order=90),
]


def seed(apps, schema_editor):
    LeaveType = apps.get_model("leave", "LeaveType")
    for t in TYPES:
        LeaveType.objects.update_or_create(code=t["code"], defaults=dict(t, category="statutory", source_note=SOURCE))


class Migration(migrations.Migration):
    dependencies = [("leave", "0001_initial")]
    operations = [migrations.RunPython(seed, migrations.RunPython.noop)]
