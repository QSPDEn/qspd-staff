from django import forms

from .models import Department, Employee, Position


class EmployeeForm(forms.ModelForm):
    class Meta:
        model = Employee
        fields = [
            "employee_code", "scanner_code", "first_name", "last_name", "nickname",
            "department", "position", "hire_date", "termination_date", "status", "line_user_id", "note",
        ]
        widgets = {
            "hire_date": forms.DateInput(attrs={"type": "date"}, format="%Y-%m-%d"),
            "termination_date": forms.DateInput(attrs={"type": "date"}, format="%Y-%m-%d"),
            "note": forms.Textarea(attrs={"rows": 3}),
        }

    def clean_scanner_code(self):
        return self.cleaned_data.get("scanner_code") or None

    def clean_line_user_id(self):
        return self.cleaned_data.get("line_user_id") or None

    def clean(self):
        data = super().clean()
        hire, term, status = data.get("hire_date"), data.get("termination_date"), data.get("status")
        if hire and term and term < hire:
            self.add_error("termination_date", "วันสิ้นสุดงานต้องไม่ก่อนวันเริ่มงาน")
        if status == Employee.Status.TERMINATED and not term:
            self.add_error("termination_date", "พนักงานที่พ้นสภาพต้องมีวันสิ้นสุดงาน")
        return data


class DepartmentForm(forms.ModelForm):
    class Meta:
        model = Department
        fields = ["code", "name", "supervisors", "is_active"]


class PositionForm(forms.ModelForm):
    class Meta:
        model = Position
        fields = ["name", "is_active"]
