from django import forms
from django.conf import settings


class UploadForm(forms.Form):
    file = forms.FileField(label="ไฟล์ Excel จากเครื่องสแกน (.xlsx หรือ .xls)")

    def clean_file(self):
        f = self.cleaned_data["file"]
        if not f.name.lower().endswith((".xlsx", ".xls")):
            raise forms.ValidationError("รองรับเฉพาะไฟล์ .xlsx และ .xls")
        if f.size > settings.QSPD_MAX_IMPORT_BYTES:
            raise forms.ValidationError("ไฟล์ใหญ่เกินกำหนด")
        return f


class ConfirmForm(forms.Form):
    data_date = forms.DateField(label="วันที่ของข้อมูลในไฟล์", widget=forms.DateInput(attrs={"type": "date"}))
    confirm = forms.BooleanField(label="ฉันตรวจแล้วว่าวันที่นี้ตรงกับไฟล์", required=True)


class ReportConfirmForm(forms.Form):
    confirm = forms.BooleanField(label="ฉันตรวจช่วงวันที่และจำนวนแถวแล้ว", required=True)


class CancelForm(forms.Form):
    reason = forms.CharField(label="เหตุผลที่ยกเลิก", widget=forms.Textarea(attrs={"rows": 2}))


class ResolveForm(forms.Form):
    decision = forms.ChoiceField(choices=[("new", "ใช้ข้อมูลใหม่"), ("existing", "คงข้อมูลเดิม")])
    note = forms.CharField(required=False, max_length=500)
