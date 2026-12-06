from django import forms

from employees.models import Employee

from .models import LeaveRequest, LeaveType


class LeaveRequestForm(forms.ModelForm):
    class Meta:
        model = LeaveRequest
        fields = ["employee", "leave_type", "start_date", "end_date", "reason", "work_related", "evidence", "evidence_note"]
        widgets = {
            "start_date": forms.DateInput(attrs={"type": "date"}, format="%Y-%m-%d"),
            "end_date": forms.DateInput(attrs={"type": "date"}, format="%Y-%m-%d"),
            "reason": forms.Textarea(attrs={"rows": 2}),
        }

    def __init__(self, *args, user=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.fields["employee"].queryset = Employee.objects.visible_to(user).filter(status=Employee.Status.ACTIVE)
        self.fields["leave_type"].queryset = LeaveType.objects.filter(is_active=True)

    def clean(self):
        data = super().clean()
        if data.get("start_date") and data.get("end_date") and data["end_date"] < data["start_date"]:
            self.add_error("end_date", "วันสิ้นสุดต้องไม่ก่อนวันเริ่ม")
        return data


class DecisionForm(forms.Form):
    decision = forms.ChoiceField(label="ผลการพิจารณา", choices=[("approve", "อนุมัติ"), ("reject", "ไม่อนุมัติ")], widget=forms.RadioSelect)
    note = forms.CharField(label="หมายเหตุ", required=False, max_length=255)


class CancelForm(forms.Form):
    note = forms.CharField(label="เหตุผลที่ยกเลิก", max_length=255)
